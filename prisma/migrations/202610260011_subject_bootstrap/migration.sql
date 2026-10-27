-- Approved r2 §5.3: disabled User-first initialization and persisted subject
-- ownership. No projection, purge, retention date, role or product registration.
BEGIN;
DO $install$
DECLARE a text:=pg_catalog.quote_ident(current_schema()); g text:=pg_catalog.quote_ident(current_schema()||'_guard'); j text:=pg_catalog.quote_ident(current_schema()||'_jobs');
BEGIN
EXECUTE pg_catalog.replace(pg_catalog.replace(pg_catalog.replace($ddl$
ALTER TABLE @a@."DeletionRecord" ADD COLUMN run_id uuid, ADD COLUMN lease_until timestamptz;
ALTER TABLE @g@.command DROP CONSTRAINT command_recipe_check;
ALTER TABLE @g@.command ADD CHECK(recipe IN ('LISTING','ADJUSTMENT','OUTBOX','COMPLETE','AUTH_REGISTER','SUBJECT_INIT','SUBJECT_EFFECT'));
ALTER TABLE @g@.context DROP CONSTRAINT context_phase_check;
ALTER TABLE @g@.context ADD CHECK(phase IN ('NEW_IDENTITY','AUTH_LOCKED','SUBJECT_BOOTSTRAP','STOCK_BOOTSTRAP','READY','SEALED','RECOVERED'));
ALTER TABLE @g@.context ADD COLUMN subject_run uuid,ADD COLUMN subject_fence bigint;
CREATE TABLE @j@.subject_capability(login name NOT NULL,subject_id uuid NOT NULL,PRIMARY KEY(login,subject_id));
INSERT INTO @g@.permission VALUES('SUBJECT_INIT','MutationReceipt','INSERT'),('SUBJECT_EFFECT','MutationReceipt','INSERT'),('SUBJECT_EFFECT','DeletionRecord','UPDATE');

CREATE FUNCTION @g@.subject_admit_v1() RETURNS trigger LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE c @g@.context; lease @j@.context; v jsonb;
BEGIN
 IF pg_catalog.current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION USING ERRCODE='0A000',MESSAGE='unsupported transaction isolation'; END IF;
 v:=CASE WHEN TG_OP='DELETE' THEN NULL ELSE pg_catalog.to_jsonb(NEW) END;
 SELECT * INTO lease FROM @j@.context WHERE xid=pg_catalog.pg_current_xact_id() AND backend=pg_catalog.pg_backend_pid() AND login=session_user;
 IF FOUND AND TG_OP='UPDATE' AND lease.phase='JOB_LOCKED' AND lease.operation='UPDATE' AND NOT lease.admitted AND lease.ticket=v THEN
  IF (pg_catalog.to_jsonb(OLD)-ARRAY['run_id','fence','lease_until'])<>(v-ARRAY['run_id','fence','lease_until']) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='subject lease scope denied'; END IF;
  UPDATE @j@.context SET ticket=NULL,admitted=true WHERE xid=lease.xid;
  RETURN NEW;
 END IF;
 SELECT * INTO c FROM @g@.context WHERE xid=pg_catalog.pg_current_xact_id() AND backend=pg_catalog.pg_backend_pid() AND login=session_user;
 IF NOT FOUND OR NOT EXISTS(SELECT 1 FROM @g@.command WHERE login=session_user AND command=c.command AND recipe=c.recipe AND revision=1)
  OR NOT EXISTS(SELECT 1 FROM @g@.member_user WHERE xid=c.xid AND id=c.target) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='subject admission denied'; END IF;
 IF TG_OP='INSERT' AND c.recipe='SUBJECT_INIT' AND c.phase='SUBJECT_BOOTSTRAP' AND NEW.subject_id=c.target AND NEW.phase='DISABLED' AND NEW.effective_deleted_at IS NULL AND NEW.purge_at IS NULL AND NEW.cursor IS NULL AND NEW.attempts=0 AND NEW.fence=0 AND NEW.run_id IS NULL AND NEW.lease_until IS NULL THEN
  DELETE FROM @g@.ticket WHERE xid=c.xid AND relation_name='DeletionRecord' AND operation='INSERT' AND tuple=v;
  IF FOUND THEN RETURN NEW; END IF;
 END IF;
 IF TG_OP='UPDATE' AND c.recipe='SUBJECT_EFFECT' AND c.phase='READY' AND OLD.subject_id=c.target AND OLD.run_id=c.subject_run AND OLD.fence=c.subject_fence AND OLD.phase='DISABLED' AND OLD.lease_until>pg_catalog.clock_timestamp()
  AND (pg_catalog.to_jsonb(OLD)-ARRAY['cursor','attempts'])=(v-ARRAY['cursor','attempts']) AND NEW.cursor=c.proposed_receipt::text AND NEW.attempts=OLD.attempts+1
  AND EXISTS(SELECT 1 FROM @g@.member_row WHERE xid=c.xid AND relation_name='DeletionRecord' AND id=c.target AND initial_version=OLD.attempts)
  AND EXISTS(SELECT 1 FROM @g@.permission WHERE recipe=c.recipe AND relation_name='DeletionRecord' AND operation='UPDATE') THEN RETURN NEW; END IF;
 RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='subject scope denied';
END $fn$;
DROP TRIGGER guard_admit ON @a@."DeletionRecord";
CREATE TRIGGER guard_admit BEFORE INSERT OR UPDATE OR DELETE ON @a@."DeletionRecord" FOR EACH ROW EXECUTE FUNCTION @g@.subject_admit_v1();

-- The shared effect fact is recorded only AFTER actual insertion/update.
CREATE OR REPLACE FUNCTION @g@.effect_v1() RETURNS trigger LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE c @g@.context; row_id uuid; v jsonb;
BEGIN
 SELECT * INTO c FROM @g@.context WHERE xid=pg_catalog.pg_current_xact_id() AND backend=pg_catalog.pg_backend_pid() AND login=session_user;
 IF FOUND AND c.phase='READY' THEN
  v:=CASE WHEN TG_OP='DELETE' THEN pg_catalog.to_jsonb(OLD) ELSE pg_catalog.to_jsonb(NEW) END;
  row_id:=CASE WHEN TG_TABLE_NAME='StockVersion' THEN c.owner_id WHEN TG_TABLE_NAME='DeletionRecord' THEN (v->>'subject_id')::uuid ELSE (v->>'id')::uuid END;
  INSERT INTO @g@.effect_row VALUES(c.xid,TG_TABLE_NAME,row_id) ON CONFLICT DO NOTHING;
  UPDATE @g@.context SET effects=effects+1 WHERE xid=c.xid;
 END IF;
 RETURN NULL;
END $fn$;
CREATE TRIGGER guard_effect AFTER INSERT OR UPDATE OR DELETE ON @a@."DeletionRecord" FOR EACH ROW EXECUTE FUNCTION @g@.effect_v1();

CREATE FUNCTION @j@.subject_lease_v1(action text,subject uuid,expected_run uuid,expected_fence bigint,seconds integer) RETURNS TABLE(run_id uuid,fence bigint) LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE row @a@."DeletionRecord"; tuple jsonb; x xid8:=pg_catalog.pg_current_xact_id();
BEGIN
 IF pg_catalog.current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION USING ERRCODE='0A000',MESSAGE='unsupported transaction isolation'; END IF;
 IF action IS NULL OR action NOT IN ('CLAIM','RENEW','TAKEOVER') OR seconds IS NULL OR seconds NOT BETWEEN 1 AND 60
  OR NOT EXISTS(SELECT 1 FROM @j@.subject_capability WHERE login=session_user AND subject_id=subject)
  OR EXISTS(SELECT 1 FROM @g@.context WHERE xid=x) OR EXISTS(SELECT 1 FROM @j@.context WHERE xid=x) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='subject capability denied'; END IF;
 -- Existing fence ONLY. Absence is initialized by disabled User-first entry.
 PERFORM subject_id FROM @a@."DeletionRecord" WHERE subject_id=subject FOR UPDATE;
 SELECT * INTO row FROM @a@."DeletionRecord" WHERE subject_id=subject;
 IF NOT FOUND OR row.phase<>'DISABLED' THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='FORBIDDEN'; END IF;
 IF action='CLAIM' THEN
  IF row.run_id IS NOT NULL OR row.lease_until IS NOT NULL OR row.fence<>0 THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='FORBIDDEN'; END IF;
  row.run_id:=pg_catalog.gen_random_uuid();row.fence:=1;
 ELSIF action='RENEW' THEN
  IF row.run_id IS NULL OR row.run_id IS DISTINCT FROM expected_run OR row.fence IS DISTINCT FROM expected_fence OR row.lease_until IS NULL OR row.lease_until<=pg_catalog.clock_timestamp() THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='FORBIDDEN'; END IF;
 ELSE
  IF row.run_id IS NULL OR row.lease_until IS NULL OR row.lease_until>pg_catalog.clock_timestamp() THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='FORBIDDEN'; END IF;
  row.run_id:=pg_catalog.gen_random_uuid();row.fence:=row.fence+1;
 END IF;
 row.lease_until:=pg_catalog.clock_timestamp()+pg_catalog.make_interval(secs=>seconds);tuple:=pg_catalog.to_jsonb(row);
 SET CONSTRAINTS @j@.guard_job_lifecycle DEFERRED;
 INSERT INTO @j@.context(xid,backend,login,phase,operation,ticket) VALUES(x,pg_catalog.pg_backend_pid(),session_user,'JOB_LOCKED','UPDATE',tuple);
 UPDATE @a@."DeletionRecord" SET run_id=row.run_id,fence=row.fence,lease_until=row.lease_until WHERE subject_id=subject;
 UPDATE @j@.context SET phase='JOB_SEALED' WHERE xid=x AND admitted AND ticket IS NULL;
 IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='subject ticket not consumed'; END IF;
 RETURN QUERY SELECT row.run_id,row.fence;
END $fn$;
CREATE FUNCTION @a@.claim_subject_v1(subject uuid,seconds integer) RETURNS TABLE(run_id uuid,fence bigint) LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
BEGIN RETURN QUERY SELECT * FROM @j@.subject_lease_v1('CLAIM',subject,NULL,NULL,seconds); END $fn$;
CREATE FUNCTION @a@.renew_subject_v1(subject uuid,r uuid,f bigint,seconds integer) RETURNS TABLE(run_id uuid,fence bigint) LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
BEGIN RETURN QUERY SELECT * FROM @j@.subject_lease_v1('RENEW',subject,r,f,seconds); END $fn$;
CREATE FUNCTION @a@.takeover_subject_v1(subject uuid,seconds integer) RETURNS TABLE(run_id uuid,fence bigint) LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
BEGIN RETURN QUERY SELECT * FROM @j@.subject_lease_v1('TAKEOVER',subject,NULL,NULL,seconds); END $fn$;

-- Private closed family helper. No service/phase/owner flags or member arrays.
CREATE FUNCTION @a@.enter_subject_domain_v1(cmd text,subject uuid,run uuid,f bigint,delivery_key text,request_hash text,receipt_id uuid,initializing boolean) RETURNS uuid LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE pid uuid; disabled timestamptz; x xid8:=pg_catalog.pg_current_xact_id(); recipe_name text; tuple jsonb;
BEGIN
 IF pg_catalog.current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION USING ERRCODE='0A000',MESSAGE='unsupported transaction isolation'; END IF;
 IF EXISTS(SELECT 1 FROM @g@.context WHERE xid=x) OR EXISTS(SELECT 1 FROM @j@.context WHERE xid=x) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='mutation reentry denied'; END IF;
 recipe_name:=CASE WHEN initializing THEN 'SUBJECT_INIT' ELSE 'SUBJECT_EFFECT' END;
 IF initializing IS NULL OR NOT EXISTS(SELECT 1 FROM @j@.subject_capability WHERE login=session_user AND subject_id=subject)
  OR NOT EXISTS(SELECT 1 FROM @g@.command WHERE login=session_user AND command=cmd AND recipe=recipe_name AND revision=1)
  OR receipt_id IS NULL OR delivery_key IS NULL OR octet_length(delivery_key) NOT BETWEEN 1 AND 128 OR request_hash IS NULL OR request_hash !~ '^[0-9a-f]{64}$' THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='FORBIDDEN'; END IF;
 -- Complete User set is exactly the mapped disabled subject, acquired first.
 PERFORM id FROM @a@."User" WHERE id=subject FOR UPDATE;
 SELECT disabled_at INTO disabled FROM @a@."User" WHERE id=subject;
 IF NOT FOUND OR disabled IS NULL THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='FORBIDDEN'; END IF;
 PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('principal:deletion.v1',3));
 SELECT id INTO pid FROM @a@."MutationPrincipal" WHERE kind='WORKER' AND service_name='deletion.v1';
 IF pid IS NULL THEN pid:=pg_catalog.gen_random_uuid(); END IF;
 SET CONSTRAINTS @g@.guard_lifecycle DEFERRED;
 INSERT INTO @g@.context(xid,backend,login,command,recipe,phase,actor,owner_id,principal,client_key,payload_hash,proposed_receipt,target,service_name,subject_run,subject_fence)
 VALUES(x,pg_catalog.pg_backend_pid(),session_user,cmd,recipe_name,'AUTH_LOCKED',subject,subject,pid,delivery_key,request_hash,receipt_id,subject,'deletion.v1',run,f);
 INSERT INTO @g@.member_user VALUES(x,subject);
 IF NOT EXISTS(SELECT 1 FROM @a@."MutationPrincipal" WHERE id=pid) THEN
  INSERT INTO @g@.ticket VALUES(x,'MutationPrincipal','INSERT',pg_catalog.jsonb_build_object('id',pid,'kind','WORKER','user_id',NULL,'service_name','deletion.v1'));
  INSERT INTO @a@."MutationPrincipal"(id,kind,service_name) VALUES(pid,'WORKER','deletion.v1');
 END IF;
 PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(pid::text||':'||cmd||':'||delivery_key,1));
 IF initializing THEN
  IF EXISTS(SELECT 1 FROM @a@."DeletionRecord" WHERE subject_id=subject) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='subject already initialized'; END IF;
  UPDATE @g@.context SET phase='SUBJECT_BOOTSTRAP' WHERE xid=x;
  tuple:=pg_catalog.jsonb_build_object('subject_id',subject,'effective_deleted_at',NULL,'purge_at',NULL,'phase','DISABLED','cursor',NULL,'attempts',0,'fence',0,'run_id',NULL,'lease_until',NULL);
  INSERT INTO @g@.ticket VALUES(x,'DeletionRecord','INSERT',tuple);
  INSERT INTO @a@."DeletionRecord" SELECT (pg_catalog.jsonb_populate_record(NULL::@a@."DeletionRecord",tuple)).*;
  IF EXISTS(SELECT 1 FROM @g@.ticket WHERE xid=x) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='subject ticket not consumed'; END IF;
  UPDATE @g@.context SET phase='AUTH_LOCKED' WHERE xid=x;
 ELSE
  PERFORM subject_id FROM @a@."DeletionRecord" WHERE subject_id=subject FOR UPDATE;
  IF NOT EXISTS(SELECT 1 FROM @a@."DeletionRecord" WHERE subject_id=subject AND phase='DISABLED' AND run_id=run AND fence=f AND lease_until>pg_catalog.clock_timestamp()) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='FORBIDDEN'; END IF;
 END IF;
 INSERT INTO @g@.member_row(xid,relation_name,id,initial_version) SELECT x,'DeletionRecord',subject_id,attempts FROM @a@."DeletionRecord" WHERE subject_id=subject;
 RETURN pid;
END $fn$;
CREATE FUNCTION @a@.enter_subject_init_v1(cmd text,subject uuid,delivery_key text,request_hash text,receipt_id uuid) RETURNS uuid LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
BEGIN RETURN @a@.enter_subject_domain_v1(cmd,subject,NULL,NULL,delivery_key,request_hash,receipt_id,true); END $fn$;
CREATE FUNCTION @a@.enter_subject_effect_v1(cmd text,subject uuid,run uuid,f bigint,delivery_key text,request_hash text,receipt_id uuid) RETURNS uuid LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
BEGIN RETURN @a@.enter_subject_domain_v1(cmd,subject,run,f,delivery_key,request_hash,receipt_id,false); END $fn$;
CREATE FUNCTION @a@.prepare_subject_v1() RETURNS void LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE c @g@.context;
BEGIN
 IF pg_catalog.current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION USING ERRCODE='0A000',MESSAGE='unsupported transaction isolation'; END IF;
 SELECT * INTO c FROM @g@.context WHERE xid=pg_catalog.pg_current_xact_id() AND backend=pg_catalog.pg_backend_pid() AND login=session_user AND phase='AUTH_LOCKED' AND recipe IN ('SUBJECT_INIT','SUBJECT_EFFECT');
 IF NOT FOUND OR EXISTS(SELECT 1 FROM @g@.ticket WHERE xid=c.xid) OR NOT EXISTS(SELECT 1 FROM @g@.member_row WHERE xid=c.xid AND relation_name='DeletionRecord' AND id=c.target)
  OR EXISTS(SELECT 1 FROM @a@."MutationReceipt" WHERE principal_id=c.principal AND command=c.command AND client_key=c.client_key) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='subject phase denied'; END IF;
 UPDATE @g@.context SET phase='READY' WHERE xid=c.xid;
END $fn$;
CREATE FUNCTION @a@.seal_subject_v1(receipt_id uuid) RETURNS void LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE c @g@.context; d @a@."DeletionRecord"; r @a@."MutationReceipt"; initial integer;
BEGIN
 IF pg_catalog.current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION USING ERRCODE='0A000',MESSAGE='unsupported transaction isolation'; END IF;
 SELECT * INTO c FROM @g@.context WHERE xid=pg_catalog.pg_current_xact_id() AND backend=pg_catalog.pg_backend_pid() AND login=session_user AND phase='READY' AND recipe IN ('SUBJECT_INIT','SUBJECT_EFFECT');
 IF NOT FOUND OR c.fresh_receipt IS DISTINCT FROM receipt_id OR c.proposed_receipt IS DISTINCT FROM receipt_id THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='fresh subject receipt required'; END IF;
 SELECT * INTO STRICT d FROM @a@."DeletionRecord" WHERE subject_id=c.target;
 SELECT * INTO STRICT r FROM @a@."MutationReceipt" WHERE id=receipt_id;
 SELECT initial_version INTO STRICT initial FROM @g@.member_row WHERE xid=c.xid AND relation_name='DeletionRecord' AND id=c.target;
 IF d.phase<>'DISABLED' OR d.effective_deleted_at IS NOT NULL OR d.purge_at IS NOT NULL OR r.resource_kind<>'DeletionRecord' OR r.resource_id<>c.target THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='subject truth mismatch'; END IF;
 IF c.recipe='SUBJECT_INIT' THEN
  IF d.cursor IS NOT NULL OR d.attempts<>0 OR d.fence<>0 OR d.run_id IS NOT NULL OR d.lease_until IS NOT NULL OR r.outcome<>'DISABLED' OR r.result_version<>0 OR c.effects<>0 THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='subject bootstrap mismatch'; END IF;
 ELSE
  IF d.run_id IS DISTINCT FROM c.subject_run OR d.fence IS DISTINCT FROM c.subject_fence OR d.lease_until IS NULL OR d.lease_until<=pg_catalog.clock_timestamp() THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='FORBIDDEN'; END IF;
  IF r.outcome<>'CHECKPOINTED' OR r.result_version<>initial+1 OR d.attempts<>initial+1 OR d.cursor IS DISTINCT FROM c.proposed_receipt::text OR c.effects<>1
   OR NOT EXISTS(SELECT 1 FROM @g@.effect_row WHERE xid=c.xid AND relation_name='DeletionRecord' AND id=c.target) THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='subject checkpoint mismatch'; END IF;
 END IF;
 UPDATE @g@.context SET phase='SEALED' WHERE xid=c.xid;
 SET CONSTRAINTS ALL IMMEDIATE;
END $fn$;
CREATE FUNCTION @a@.finish_subject_recovery_v1(receipt_id uuid) RETURNS void LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE c @g@.context;
BEGIN
 IF pg_catalog.current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION USING ERRCODE='0A000',MESSAGE='unsupported transaction isolation'; END IF;
 SELECT * INTO c FROM @g@.context WHERE xid=pg_catalog.pg_current_xact_id() AND backend=pg_catalog.pg_backend_pid() AND login=session_user AND phase='AUTH_LOCKED' AND recipe='SUBJECT_EFFECT';
 IF NOT FOUND OR NOT EXISTS(SELECT 1 FROM @j@.subject_capability WHERE login=session_user AND subject_id=c.target)
  OR NOT EXISTS(SELECT 1 FROM @a@."DeletionRecord" WHERE subject_id=c.target AND phase='DISABLED' AND run_id=c.subject_run AND fence=c.subject_fence AND lease_until>pg_catalog.clock_timestamp())
  OR NOT EXISTS(SELECT 1 FROM @a@."MutationReceipt" WHERE id=receipt_id AND resource_kind='DeletionRecord' AND resource_id=c.target AND outcome='CHECKPOINTED') THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='FORBIDDEN'; END IF;
 PERFORM @a@.finish_domain_recovery_v1(receipt_id);
END $fn$;
-- The common public recovery entry cannot bypass subject lease validation.
CREATE OR REPLACE FUNCTION @a@.finish_recovery_v1(receipt_id uuid) RETURNS void LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE c @g@.context;
BEGIN
 IF pg_catalog.current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION USING ERRCODE='0A000',MESSAGE='unsupported transaction isolation'; END IF;
 SELECT * INTO c FROM @g@.context WHERE xid=pg_catalog.pg_current_xact_id() AND backend=pg_catalog.pg_backend_pid() AND login=session_user AND phase='AUTH_LOCKED';
 IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='mutation phase denied'; END IF;
 IF c.recipe='SUBJECT_EFFECT' THEN PERFORM @a@.finish_subject_recovery_v1(receipt_id); RETURN; END IF;
 IF c.recipe IN ('SUBJECT_INIT','AUTH_REGISTER') THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='bootstrap recovery requires current authentication'; END IF;
 IF c.job_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM @a@."WorkerJob" WHERE id=c.job_id AND run_id=c.job_run AND fence=c.job_fence AND status='RUNNING' AND lease_until>pg_catalog.clock_timestamp()) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='FORBIDDEN'; END IF;
 PERFORM @a@.finish_domain_recovery_v1(receipt_id);
END $fn$;
REVOKE ALL ON TABLE @j@.subject_capability FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION @g@.subject_admit_v1(),@j@.subject_lease_v1(text,uuid,uuid,bigint,integer),@a@.claim_subject_v1(uuid,integer),@a@.renew_subject_v1(uuid,uuid,bigint,integer),@a@.takeover_subject_v1(uuid,integer),@a@.enter_subject_domain_v1(text,uuid,uuid,bigint,text,text,uuid,boolean),@a@.enter_subject_init_v1(text,uuid,text,text,uuid),@a@.enter_subject_effect_v1(text,uuid,uuid,bigint,text,text,uuid),@a@.prepare_subject_v1(),@a@.seal_subject_v1(uuid),@a@.finish_subject_recovery_v1(uuid) FROM PUBLIC;
$ddl$,'@a@',a),'@g@',g),'@j@',j);
END $install$;
COMMIT;
