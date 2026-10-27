-- Fixed auto-transfer job lifecycle and held-fence effect foundation.
-- No roles, capabilities or product commands are enabled by this migration.
BEGIN;
DO $install$
DECLARE a text:=pg_catalog.quote_ident(current_schema()); g text:=pg_catalog.quote_ident(current_schema()||'_guard'); j text:=pg_catalog.quote_ident(current_schema()||'_jobs'); acl record;
BEGIN
EXECUTE 'CREATE SCHEMA '||j;
EXECUTE 'REVOKE ALL ON SCHEMA '||j||' FROM PUBLIC';
EXECUTE pg_catalog.replace(pg_catalog.replace(pg_catalog.replace($ddl$
CREATE TABLE @j@.capability(login name NOT NULL,service text NOT NULL CHECK(service='auto-transfer.v1'),kind text NOT NULL CHECK(kind='auto-transfer'),source text NOT NULL,PRIMARY KEY(login,kind,source));
CREATE TABLE @j@.partition(kind text NOT NULL,source text NOT NULL,job_id uuid NOT NULL UNIQUE,PRIMARY KEY(kind,source));
CREATE TABLE @j@.context(xid xid8 PRIMARY KEY,backend integer NOT NULL,login name NOT NULL,phase text NOT NULL CHECK(phase IN ('JOB_LOCKED','JOB_SEALED')),operation text NOT NULL,ticket jsonb,admitted boolean NOT NULL DEFAULT false);
ALTER TABLE @g@.context ADD COLUMN service_name text,ADD COLUMN job_id uuid,ADD COLUMN job_run uuid,ADD COLUMN job_fence bigint,ADD COLUMN existing_transfer uuid;
INSERT INTO @g@.permission VALUES('COMPLETE','WorkerJob','UPDATE');

CREATE FUNCTION @j@.lifecycle_v1() RETURNS trigger LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE c @j@.context;
BEGIN
 SELECT * INTO c FROM @j@.context WHERE xid=NEW.xid;
 IF NOT FOUND OR c.backend<>pg_catalog.pg_backend_pid() OR c.login<>session_user OR c.phase<>'JOB_SEALED' OR c.ticket IS NOT NULL OR NOT c.admitted THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='unsealed job operation'; END IF;
 RETURN NULL;
END $fn$;
CREATE CONSTRAINT TRIGGER guard_job_lifecycle AFTER INSERT OR UPDATE ON @j@.context DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION @j@.lifecycle_v1();

CREATE FUNCTION @j@.admit_v1() RETURNS trigger LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE c @j@.context; e record;
BEGIN
 IF pg_catalog.current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION USING ERRCODE='0A000',MESSAGE='unsupported transaction isolation'; END IF;
 SELECT * INTO c FROM @j@.context WHERE xid=pg_catalog.pg_current_xact_id() AND backend=pg_catalog.pg_backend_pid() AND login=session_user;
 IF FOUND AND c.phase='JOB_LOCKED' AND c.operation=TG_OP AND c.ticket=pg_catalog.to_jsonb(NEW) AND NOT c.admitted THEN
  UPDATE @j@.context SET ticket=NULL,admitted=true WHERE xid=c.xid;
  RETURN NEW;
 END IF;
 SELECT ctx.job_id,ctx.job_run,ctx.job_fence,ctx.phase INTO e FROM @g@.context ctx
  JOIN @g@.command cmd ON cmd.login=ctx.login AND cmd.command=ctx.command AND cmd.recipe=ctx.recipe AND cmd.revision=1
  JOIN @g@.permission perm ON perm.recipe=ctx.recipe AND perm.relation_name='WorkerJob' AND perm.operation='UPDATE'
  WHERE ctx.xid=pg_catalog.pg_current_xact_id() AND ctx.backend=pg_catalog.pg_backend_pid() AND ctx.login=session_user;
 IF TG_OP='UPDATE' AND FOUND AND e.phase='READY' AND OLD.id=e.job_id AND OLD.run_id=e.job_run AND OLD.fence=e.job_fence AND OLD.status='RUNNING' AND OLD.lease_until>pg_catalog.clock_timestamp()
  AND (pg_catalog.to_jsonb(OLD)-ARRAY['cursor','accepted_count'])=(pg_catalog.to_jsonb(NEW)-ARRAY['cursor','accepted_count']) AND NEW.accepted_count=OLD.accepted_count+1 THEN RETURN NEW; END IF;
 RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='job admission denied';
END $fn$;
DROP TRIGGER guard_admit ON @a@."WorkerJob";
CREATE TRIGGER guard_admit BEFORE INSERT OR UPDATE OR DELETE ON @a@."WorkerJob" FOR EACH ROW EXECUTE FUNCTION @j@.admit_v1();

CREATE FUNCTION @j@.lease_v1(action text,k text,s text,expected_run uuid,expected_fence bigint,seconds integer) RETURNS TABLE(job_id uuid,run_id uuid,fence bigint)
 LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE row @a@."WorkerJob"; jid uuid; xid_now xid8:=pg_catalog.pg_current_xact_id(); tuple jsonb;
BEGIN
 IF pg_catalog.current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION USING ERRCODE='0A000',MESSAGE='unsupported transaction isolation'; END IF;
 IF seconds IS NULL OR seconds NOT BETWEEN 1 AND 60 OR action NOT IN ('CLAIM','RENEW','TAKEOVER')
  OR NOT EXISTS(SELECT 1 FROM @j@.capability WHERE login=session_user AND kind=k AND source=s)
  OR EXISTS(SELECT 1 FROM @j@.context WHERE xid=xid_now) OR EXISTS(SELECT 1 FROM @g@.context WHERE xid=xid_now) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='job capability denied'; END IF;
 PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('job:'||k||':'||s,2));
 SELECT p.job_id INTO jid FROM @j@.partition p WHERE kind=k AND source=s;
 IF jid IS NOT NULL THEN SELECT * INTO row FROM @a@."WorkerJob" WHERE id=jid FOR UPDATE; END IF;
 IF action='CLAIM' THEN
  IF jid IS NOT NULL OR EXISTS(SELECT 1 FROM @a@."WorkerJob" WHERE kind=k AND source=s) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='job already claimed'; END IF;
  jid:=pg_catalog.gen_random_uuid();
  tuple:=pg_catalog.jsonb_build_object('id',jid,'kind',k,'source',s,'run_id',pg_catalog.gen_random_uuid(),'cursor',NULL,'lease_until',pg_catalog.clock_timestamp()+pg_catalog.make_interval(secs=>seconds),'fence',1,'status','RUNNING','retries',0,'attempts',1,'attempted_count',0,'accepted_count',0,'quarantine_count',0,'retried_count',0,'snapshot_version',NULL,'mapping_version',NULL,'code_version',NULL,'last_error',NULL,'started_at',pg_catalog.clock_timestamp(),'completed_at',NULL);
 ELSE
  IF row.id IS NULL OR row.status<>'RUNNING' OR (action='RENEW' AND (row.run_id IS DISTINCT FROM expected_run OR row.fence IS DISTINCT FROM expected_fence OR row.lease_until<=pg_catalog.clock_timestamp()))
   OR (action='TAKEOVER' AND row.lease_until>pg_catalog.clock_timestamp()) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='FORBIDDEN'; END IF;
  IF action='TAKEOVER' THEN row.run_id:=pg_catalog.gen_random_uuid(); row.fence:=row.fence+1; row.attempts:=row.attempts+1; END IF;
  row.lease_until:=pg_catalog.clock_timestamp()+pg_catalog.make_interval(secs=>seconds);
  tuple:=pg_catalog.to_jsonb(row);
 END IF;
 SET CONSTRAINTS @j@.guard_job_lifecycle DEFERRED;
 INSERT INTO @j@.context(xid,backend,login,phase,operation,ticket) VALUES(xid_now,pg_catalog.pg_backend_pid(),session_user,'JOB_LOCKED',CASE WHEN action='CLAIM' THEN 'INSERT' ELSE 'UPDATE' END,tuple);
 IF action='CLAIM' THEN
  INSERT INTO @j@.partition VALUES(k,s,jid);
  INSERT INTO @a@."WorkerJob" SELECT (pg_catalog.jsonb_populate_record(NULL::@a@."WorkerJob",tuple)).*;
 ELSE
  UPDATE @a@."WorkerJob" SET run_id=(tuple->>'run_id')::uuid,fence=(tuple->>'fence')::bigint,attempts=(tuple->>'attempts')::integer,lease_until=(tuple->>'lease_until')::timestamptz WHERE id=jid;
 END IF;
 UPDATE @j@.context SET phase='JOB_SEALED' WHERE xid=xid_now AND ticket IS NULL AND admitted;
 IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='job ticket not consumed'; END IF;
 RETURN QUERY SELECT w.id,w.run_id,w.fence FROM @a@."WorkerJob" w WHERE w.id=jid;
END $fn$;
CREATE FUNCTION @a@.claim_job_v1(k text,s text,seconds integer) RETURNS TABLE(job_id uuid,run_id uuid,fence bigint) LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
BEGIN RETURN QUERY SELECT * FROM @j@.lease_v1('CLAIM',k,s,NULL,NULL,seconds); END $fn$;
CREATE FUNCTION @a@.renew_job_v1(k text,s text,r uuid,f bigint,seconds integer) RETURNS TABLE(job_id uuid,run_id uuid,fence bigint) LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
BEGIN RETURN QUERY SELECT * FROM @j@.lease_v1('RENEW',k,s,r,f,seconds); END $fn$;
CREATE FUNCTION @a@.takeover_job_v1(k text,s text,seconds integer) RETURNS TABLE(job_id uuid,run_id uuid,fence bigint) LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
BEGIN RETURN QUERY SELECT * FROM @j@.lease_v1('TAKEOVER',k,s,NULL,NULL,seconds); END $fn$;

-- Internal domain implementations retain their exact v1 bodies. Public wrappers
-- exclude JOB contexts BEFORE seeking any User/domain lock, not after entry.
ALTER FUNCTION @a@.enter_auth_v1(text,uuid,uuid,uuid,uuid,text,text,uuid) RENAME TO enter_owner_v1;
ALTER FUNCTION @a@.enter_complete_v1(text,uuid,uuid,uuid,uuid,uuid,uuid,text,text,uuid) RENAME TO enter_complete_domain_v1;
ALTER FUNCTION @a@.seal_write_v1(uuid) RENAME TO seal_domain_v1;
ALTER FUNCTION @a@.finish_recovery_v1(uuid) RENAME TO finish_domain_recovery_v1;
CREATE FUNCTION @a@.enter_auth_v1(cmd text,actor_id uuid,session_id uuid,owner_id uuid,variant_id uuid,delivery_key text,request_hash text,receipt_id uuid) RETURNS uuid LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
BEGIN
 IF pg_catalog.current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION USING ERRCODE='0A000',MESSAGE='unsupported transaction isolation'; END IF;
 IF EXISTS(SELECT 1 FROM @j@.context WHERE xid=pg_catalog.pg_current_xact_id()) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='job context excludes domain entry'; END IF;
 RETURN @a@.enter_owner_v1(cmd,actor_id,session_id,owner_id,variant_id,delivery_key,request_hash,receipt_id);
END $fn$;
CREATE FUNCTION @a@.enter_complete_v1(cmd text,actor_id uuid,session_id uuid,reservation_id uuid,expected_seller uuid,expected_buyer uuid,expected_variant uuid,delivery_key text,request_hash text,receipt_id uuid) RETURNS uuid LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
BEGIN
 IF pg_catalog.current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION USING ERRCODE='0A000',MESSAGE='unsupported transaction isolation'; END IF;
 IF EXISTS(SELECT 1 FROM @j@.context WHERE xid=pg_catalog.pg_current_xact_id()) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='job context excludes domain entry'; END IF;
 RETURN @a@.enter_complete_domain_v1(cmd,actor_id,session_id,reservation_id,expected_seller,expected_buyer,expected_variant,delivery_key,request_hash,receipt_id);
END $fn$;

CREATE FUNCTION @g@.principal_v2() RETURNS trigger LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE c @g@.context; expected jsonb;
BEGIN
 IF pg_catalog.current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION USING ERRCODE='0A000',MESSAGE='unsupported transaction isolation'; END IF;
 SELECT * INTO c FROM @g@.context WHERE xid=pg_catalog.pg_current_xact_id() AND backend=pg_catalog.pg_backend_pid() AND login=session_user AND phase='AUTH_LOCKED';
 IF NOT FOUND OR TG_OP<>'INSERT' THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='principal admission denied'; END IF;
 expected:=CASE WHEN c.service_name IS NULL THEN pg_catalog.jsonb_build_object('id',c.principal,'kind','USER','user_id',c.actor,'service_name',NULL) ELSE pg_catalog.jsonb_build_object('id',c.principal,'kind','WORKER','user_id',NULL,'service_name',c.service_name) END;
 DELETE FROM @g@.ticket WHERE xid=c.xid AND relation_name='MutationPrincipal' AND operation='INSERT' AND tuple=expected AND tuple=pg_catalog.to_jsonb(NEW);
 IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='principal ticket denied'; END IF;
 RETURN NEW;
END $fn$;
DROP TRIGGER guard_admit ON @a@."MutationPrincipal";
CREATE TRIGGER guard_admit BEFORE INSERT OR UPDATE OR DELETE ON @a@."MutationPrincipal" FOR EACH ROW EXECUTE FUNCTION @g@.principal_v2();

CREATE FUNCTION @a@.enter_worker_v1(cmd text,service text,jid uuid,run uuid,f bigint,target_id uuid,expected_seller uuid,expected_buyer uuid,expected_variant uuid,delivery_key text,request_hash text,receipt_id uuid) RETURNS uuid LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE seller uuid; buyer uuid; variant uuid; listing uuid; revision uuid; uid uuid; pid uuid; expected_job uuid;
BEGIN
 IF pg_catalog.current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION USING ERRCODE='0A000',MESSAGE='unsupported transaction isolation'; END IF;
 IF EXISTS(SELECT 1 FROM @j@.context WHERE xid=pg_catalog.pg_current_xact_id()) OR EXISTS(SELECT 1 FROM @g@.context WHERE xid=pg_catalog.pg_current_xact_id()) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='mutation reentry denied'; END IF;
 IF service IS DISTINCT FROM 'auto-transfer.v1' OR NOT EXISTS(SELECT 1 FROM @j@.capability cap WHERE cap.login=session_user AND cap.service=enter_worker_v1.service AND cap.kind='auto-transfer' AND cap.source=target_id::text)
  OR NOT EXISTS(SELECT 1 FROM @g@.command reg WHERE login=session_user AND command=cmd AND recipe='COMPLETE' AND reg.revision=1)
  OR receipt_id IS NULL OR delivery_key IS NULL OR octet_length(delivery_key) NOT BETWEEN 1 AND 128 OR request_hash IS NULL OR request_hash !~ '^[0-9a-f]{64}$' THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='FORBIDDEN'; END IF;
 SELECT seller_id,buyer_id,variant_id,listing_id,current_revision_id INTO seller,buyer,variant,listing,revision FROM @a@."Reservation" WHERE id=target_id;
 IF NOT FOUND OR seller=buyer OR seller IS DISTINCT FROM expected_seller OR buyer IS DISTINCT FROM expected_buyer OR variant IS DISTINCT FROM expected_variant THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='FORBIDDEN'; END IF;
 FOR uid IN SELECT id FROM @a@."User" WHERE id IN (seller,buyer) ORDER BY id FOR UPDATE LOOP
  IF EXISTS(SELECT 1 FROM @a@."User" WHERE id=uid AND disabled_at IS NOT NULL) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='FORBIDDEN'; END IF;
 END LOOP;
 IF NOT EXISTS(SELECT 1 FROM @a@."Reservation" WHERE id=target_id AND seller_id=seller AND buyer_id=buyer AND variant_id=variant AND listing_id=listing AND current_revision_id=revision) THEN RAISE EXCEPTION USING ERRCODE='40001',MESSAGE='LOCK_PLAN_CHANGED'; END IF;
 PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('principal:'||service,3));
 SELECT id INTO pid FROM @a@."MutationPrincipal" WHERE kind='WORKER' AND service_name=service;
 IF pid IS NULL THEN pid:=pg_catalog.gen_random_uuid(); END IF;
 SET CONSTRAINTS @g@.guard_lifecycle DEFERRED;
 INSERT INTO @g@.context(xid,backend,login,command,recipe,phase,actor,owner_id,variant,principal,client_key,payload_hash,proposed_receipt,target,buyer,listing,revision_id,service_name,job_id,job_run,job_fence)
 VALUES(pg_catalog.pg_current_xact_id(),pg_catalog.pg_backend_pid(),session_user,cmd,'COMPLETE','AUTH_LOCKED',seller,seller,variant,pid,delivery_key,request_hash,receipt_id,target_id,buyer,listing,revision,service,jid,run,f);
 INSERT INTO @g@.member_user VALUES(pg_catalog.pg_current_xact_id(),seller),(pg_catalog.pg_current_xact_id(),buyer);
 IF NOT EXISTS(SELECT 1 FROM @a@."MutationPrincipal" WHERE id=pid) THEN
  INSERT INTO @g@.ticket VALUES(pg_catalog.pg_current_xact_id(),'MutationPrincipal','INSERT',pg_catalog.jsonb_build_object('id',pid,'kind','WORKER','user_id',NULL,'service_name',service));
  INSERT INTO @a@."MutationPrincipal"(id,kind,service_name) VALUES(pid,'WORKER',service);
  DELETE FROM @g@.ticket WHERE xid=pg_catalog.pg_current_xact_id();
 END IF;
 PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(pid::text||':'||cmd||':'||delivery_key,1));
 SELECT job_id INTO expected_job FROM @j@.partition WHERE kind='auto-transfer' AND source=target_id::text;
 IF expected_job IS DISTINCT FROM jid THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='FORBIDDEN'; END IF;
 PERFORM id FROM @a@."WorkerJob" WHERE id=jid FOR UPDATE;
 IF NOT EXISTS(SELECT 1 FROM @a@."WorkerJob" WHERE id=jid AND run_id=run AND fence=f AND status='RUNNING' AND lease_until>pg_catalog.clock_timestamp()) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='FORBIDDEN'; END IF;
 RETURN pid;
END $fn$;

CREATE FUNCTION @a@.seal_write_v1(receipt_id uuid) RETURNS void LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE c @g@.context; existing uuid;
BEGIN
 IF pg_catalog.current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION USING ERRCODE='0A000',MESSAGE='unsupported transaction isolation'; END IF;
 SELECT * INTO c FROM @g@.context WHERE xid=pg_catalog.pg_current_xact_id() AND backend=pg_catalog.pg_backend_pid() AND login=session_user AND phase='READY';
 IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='mutation phase denied'; END IF;
 IF c.job_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM @a@."WorkerJob" WHERE id=c.job_id AND run_id=c.job_run AND fence=c.job_fence AND status='RUNNING' AND lease_until>pg_catalog.clock_timestamp()) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='FORBIDDEN'; END IF;
 -- Terminal business truth can be acknowledged under another authorized scope,
 -- but never replayed. Zero effects, unchanged stocks, actual fresh receipt.
 IF c.recipe='COMPLETE' AND c.effects=0 THEN
  SELECT t.id INTO existing FROM @a@."Transfer" t JOIN @a@."Reservation" r ON r.id=t.reservation_id WHERE r.id=c.target AND r.status='COMPLETED';
  IF existing IS NULL OR c.fresh_receipt IS DISTINCT FROM receipt_id OR NOT EXISTS(SELECT 1 FROM @a@."MutationReceipt" WHERE id=receipt_id AND resource_kind='Reservation' AND resource_id=c.target AND outcome='COMPLETED' AND result_version=(SELECT version FROM @a@."Reservation" WHERE id=c.target))
   OR EXISTS(SELECT 1 FROM @g@.member_stock m JOIN @a@."StockVersion" s ON s.user_id=m.owner_id AND s.variant_id=m.variant WHERE m.xid=c.xid AND s.version<>m.initial_version) THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='terminal truth mismatch'; END IF;
  UPDATE @g@.context SET phase='SEALED',existing_transfer=existing WHERE xid=c.xid;
  SET CONSTRAINTS ALL IMMEDIATE;
  RETURN;
 END IF;
 PERFORM @a@.seal_domain_v1(receipt_id);
END $fn$;
CREATE FUNCTION @a@.finish_recovery_v1(receipt_id uuid) RETURNS void LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE c @g@.context;
BEGIN
 IF pg_catalog.current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION USING ERRCODE='0A000',MESSAGE='unsupported transaction isolation'; END IF;
 SELECT * INTO c FROM @g@.context WHERE xid=pg_catalog.pg_current_xact_id() AND backend=pg_catalog.pg_backend_pid() AND login=session_user AND phase='AUTH_LOCKED';
 IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='mutation phase denied'; END IF;
 IF c.job_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM @a@."WorkerJob" WHERE id=c.job_id AND run_id=c.job_run AND fence=c.job_fence AND status='RUNNING' AND lease_until>pg_catalog.clock_timestamp()) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='FORBIDDEN'; END IF;
 PERFORM @a@.finish_domain_recovery_v1(receipt_id);
END $fn$;
REVOKE ALL ON ALL TABLES IN SCHEMA @j@ FROM PUBLIC;
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA @j@ FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION @g@.principal_v2(),@a@.claim_job_v1(text,text,integer),@a@.renew_job_v1(text,text,uuid,bigint,integer),@a@.takeover_job_v1(text,text,integer),@a@.enter_worker_v1(text,text,uuid,uuid,bigint,uuid,uuid,uuid,uuid,text,text,uuid),@a@.enter_auth_v1(text,uuid,uuid,uuid,uuid,text,text,uuid),@a@.enter_complete_v1(text,uuid,uuid,uuid,uuid,uuid,uuid,text,text,uuid),@a@.seal_write_v1(uuid),@a@.finish_recovery_v1(uuid) FROM PUBLIC;
$ddl$,'@a@',a),'@g@',g),'@j@',j);
-- Rename preserves existing ACLs. Close every former public API grantee on the
-- internal implementations; only the dedicated guard owner is regranted later.
FOR acl IN SELECT p.oid::regprocedure signature,r.rolname FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace CROSS JOIN LATERAL pg_catalog.aclexplode(coalesce(p.proacl,pg_catalog.acldefault('f',p.proowner))) x LEFT JOIN pg_catalog.pg_roles r ON r.oid=x.grantee
 WHERE n.nspname=current_schema() AND p.proname IN ('enter_owner_v1','enter_complete_domain_v1','seal_domain_v1','finish_domain_recovery_v1') AND x.grantee<>p.proowner LOOP
 EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION %s FROM %s',acl.signature,CASE WHEN acl.rolname IS NULL THEN 'PUBLIC' ELSE pg_catalog.quote_ident(acl.rolname) END);
END LOOP;
END $install$;
COMMIT;
