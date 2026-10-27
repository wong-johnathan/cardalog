-- Authorized forward repair. 001-018 remain immutable. No table/type changes.
-- Preserve the installed signature, security attributes, owner and restricted
-- entry grants; repair retained-pin capacity, the missing projection and the
-- ADJUST event ordinal (new reservation version, not a constant business key).
BEGIN;
DO $repair$
DECLARE
 app text := current_schema();
 definition text;
 owner_name text;
 old_capacity text := 'AND rr.status IN (''PENDING'',''PROCESSING'') AND rr.id<>c.target;';
 old_projection text := '''new_revision'',v_new_rev,''prior_revision_no'',v_rev_no';
BEGIN
 SELECT pg_catalog.pg_get_functiondef(p.oid),pg_catalog.pg_get_userbyid(p.proowner)
 INTO STRICT definition,owner_name
 FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
 WHERE n.nspname=app AND p.proname='plan_adjust_v1' AND p.proargtypes='3802'::pg_catalog.oidvector;
 IF pg_catalog.strpos(definition,old_capacity)=0 OR pg_catalog.strpos(definition,old_projection)=0 THEN
  RAISE EXCEPTION '019 adjust source mismatch';
 END IF;
 -- pg_get_functiondef emits CREATE OR REPLACE FUNCTION with the original
 -- volatility, SECURITY DEFINER and fixed search_path. Never rebuild from caller data.
 definition:=pg_catalog.replace(definition,old_capacity,'AND rr.status IN (''PENDING'',''PROCESSING'');');
 definition:=pg_catalog.replace(definition,old_projection,'''new_revision'',v_new_rev,''prior_revision_id'',v_cur_rev,''prior_revision_no'',v_rev_no');
 EXECUTE definition;
 EXECUTE pg_catalog.format('ALTER FUNCTION %I.plan_adjust_v1(jsonb) OWNER TO %I',app,owner_name);
 EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION %I.plan_adjust_v1(jsonb) FROM PUBLIC',app);
 -- 017 grants no restricted role here. CREATE OR REPLACE preserves any existing
 -- provisioner's scoped entry grants, including on an already provisioned DB.
END $repair$;
DO $repair$
DECLARE
 app text := current_schema();
 definition text;
 owner_name text;
 grant_row record;
BEGIN
 SELECT pg_catalog.pg_get_functiondef(p.oid),pg_catalog.pg_get_userbyid(p.proowner)
 INTO STRICT definition,owner_name FROM pg_catalog.pg_proc p
 JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
 WHERE n.nspname=app||'_guard' AND p.proname='admit_v1' AND p.pronargs=0;
 IF pg_catalog.strpos(definition,'NEW.event_type=''Adjusted'' AND NEW.effect_type=''Reservation'' AND NEW.payload=''{}''::jsonb AND NEW.event_ordinal=0')=0 THEN RAISE EXCEPTION '019 adjustment admission source mismatch'; END IF;
 definition:=pg_catalog.replace(definition,'NEW.event_type=''Adjusted'' AND NEW.effect_type=''Reservation'' AND NEW.payload=''{}''::jsonb AND NEW.event_ordinal=0',pg_catalog.format('NEW.event_type=''Adjusted'' AND NEW.effect_type=''Reservation'' AND NEW.payload=''{}''::jsonb AND NEW.event_ordinal=(SELECT version FROM %I."Reservation" WHERE id=c.target)',app));
 EXECUTE definition;
 EXECUTE pg_catalog.format('ALTER FUNCTION %I.admit_v1() OWNER TO %I',app||'_guard',owner_name);
 EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION %I.admit_v1() FROM PUBLIC',app||'_guard');
 -- Explicitly re-assert any already provisioned non-PUBLIC entry grants.
 FOR grant_row IN
  SELECT n.nspname,p.proname,pg_catalog.pg_get_function_identity_arguments(p.oid) args,
   pg_catalog.pg_get_userbyid(a.grantee) grantee,a.is_grantable
  FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
  CROSS JOIN LATERAL pg_catalog.aclexplode(p.proacl) a
  WHERE ((n.nspname=app AND p.proname='plan_adjust_v1') OR
   (n.nspname=app||'_guard' AND p.proname='admit_v1')) AND a.grantee<>0 AND a.privilege_type='EXECUTE'
 LOOP
  EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION %I.%I(%s) TO %I%s',grant_row.nspname,grant_row.proname,grant_row.args,grant_row.grantee,CASE WHEN grant_row.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END);
 END LOOP;
END $repair$;
-- Dedicated job-only failure entry: exact tuple ticket, separate transaction
-- after the completion rollback. No domain write, session or caller payload.
DO $failure$
DECLARE a text:=pg_catalog.quote_ident(current_schema());
 j text:=pg_catalog.quote_ident(current_schema()||'_jobs');
 g text:=pg_catalog.quote_ident(current_schema()||'_guard');
 owner_name text; definition text; grant_row record;
BEGIN
EXECUTE pg_catalog.replace(pg_catalog.replace(pg_catalog.replace($ddl$
CREATE FUNCTION @a@.record_job_failure_v1(jid uuid,run uuid,f bigint,reason text)
RETURNS void LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE w @a@."WorkerJob"; tuple jsonb; xid_now xid8:=pg_catalog.pg_current_xact_id(); delay_seconds integer;
BEGIN
 IF pg_catalog.current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION USING ERRCODE='0A000',MESSAGE='unsupported transaction isolation'; END IF;
 IF reason IS NULL OR reason NOT IN ('COMPLETION_FAILED','PARTY_DISABLED')
  OR EXISTS(SELECT 1 FROM @j@.context WHERE xid=xid_now)
  OR EXISTS(SELECT 1 FROM @g@.context WHERE xid=xid_now) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='job failure denied'; END IF;
 SELECT * INTO w FROM @a@."WorkerJob" WHERE id=jid FOR UPDATE;
 IF NOT FOUND OR w.kind<>'auto-transfer' OR w.run_id IS DISTINCT FROM run OR w.fence IS DISTINCT FROM f
  OR NOT EXISTS(SELECT 1 FROM @j@.capability WHERE login=session_user AND service='auto-transfer.v1' AND kind=w.kind AND source=w.source)
  OR NOT EXISTS(SELECT 1 FROM @j@.partition WHERE kind=w.kind AND source=w.source AND job_id=w.id)
  THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='job failure denied'; END IF;
 -- Recovery of this exact run is read-only, including after terminal exhaustion.
 IF w.cursor='failed:'||run::text AND w.last_error=reason THEN RETURN; END IF;
 IF w.status<>'RUNNING' OR w.lease_until IS NULL OR w.lease_until<=pg_catalog.clock_timestamp()
  OR w.accepted_count<>0 OR w.cursor='failed:'||run::text OR w.retries>=5 THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='job failure denied'; END IF;
 w.retries:=w.retries+1;
 w.last_error:=reason;
 w.cursor:='failed:'||run::text;
 -- Persist the jittered not-before timestamp once. No sixth automatic attempt.
 delay_seconds:=least(3600,(30*pg_catalog.power(2,w.retries-1))::integer+(pg_catalog.random()*15)::integer);
 w.lease_until:=pg_catalog.clock_timestamp()+pg_catalog.make_interval(secs=>delay_seconds);
 IF w.attempts>=5 OR w.retries>=5 THEN
  w.status:='FAILED'; w.quarantine_count:=w.quarantine_count+1; w.completed_at:=pg_catalog.clock_timestamp();
 END IF;
 tuple:=pg_catalog.to_jsonb(w);
 SET CONSTRAINTS @j@.guard_job_lifecycle DEFERRED;
 INSERT INTO @j@.context(xid,backend,login,phase,operation,ticket)
 VALUES(xid_now,pg_catalog.pg_backend_pid(),session_user,'JOB_LOCKED','UPDATE',tuple);
 UPDATE @a@."WorkerJob" SET retries=w.retries,last_error=w.last_error,cursor=w.cursor,lease_until=w.lease_until,
  status=w.status,quarantine_count=w.quarantine_count,completed_at=w.completed_at WHERE id=jid;
 UPDATE @j@.context SET phase='JOB_SEALED' WHERE xid=xid_now AND ticket IS NULL AND admitted;
 IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='job ticket not consumed'; END IF;
END $fn$;
REVOKE ALL ON FUNCTION @a@.record_job_failure_v1(uuid,uuid,bigint,text) FROM PUBLIC;
$ddl$,'@a@',a),'@j@',j),'@g@',g);
SELECT pg_catalog.pg_get_userbyid(p.proowner) INTO STRICT owner_name
 FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
 WHERE n.nspname=current_schema()||'_jobs' AND p.proname='lease_v1';
EXECUTE pg_catalog.format('ALTER FUNCTION %s.record_job_failure_v1(uuid,uuid,bigint,text) OWNER TO %I',a,owner_name);
EXECUTE pg_catalog.format('GRANT UPDATE(retries,last_error,cursor,lease_until,status,quarantine_count,completed_at) ON %s."WorkerJob" TO %I',a,owner_name);
FOR grant_row IN SELECT pg_catalog.pg_get_userbyid(x.grantee) grantee FROM pg_catalog.pg_proc p
 JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
 CROSS JOIN LATERAL pg_catalog.aclexplode(p.proacl) x
 WHERE n.nspname=current_schema() AND p.proname='claim_job_v1' AND x.grantee<>0 AND x.grantee<>p.proowner AND x.privilege_type='EXECUTE'
LOOP
 EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION %s.record_job_failure_v1(uuid,uuid,bigint,text) TO %I',a,grant_row.grantee);
END LOOP;
-- A delayed/failed run may not complete after recording its failure. A later
-- takeover changes run_id/fence; only that new owner can attempt completion.
SELECT pg_catalog.pg_get_functiondef(p.oid),pg_catalog.pg_get_userbyid(p.proowner) INTO STRICT definition,owner_name
 FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
 WHERE n.nspname=current_schema() AND p.proname='enter_worker_v1';
IF pg_catalog.strpos(definition,'status=''RUNNING'' AND lease_until>pg_catalog.clock_timestamp()')=0 THEN RAISE EXCEPTION '019 worker source mismatch'; END IF;
definition:=pg_catalog.replace(definition,'status=''RUNNING'' AND lease_until>pg_catalog.clock_timestamp()',
 'status=''RUNNING'' AND cursor IS DISTINCT FROM ''failed:''||run::text AND lease_until>pg_catalog.clock_timestamp()');
EXECUTE definition;
EXECUTE pg_catalog.format('ALTER FUNCTION %s.enter_worker_v1(text,text,uuid,uuid,bigint,uuid,uuid,uuid,uuid,text,text,uuid) OWNER TO %I',a,owner_name);
EXECUTE pg_catalog.format('GRANT SELECT(cursor) ON %s."WorkerJob" TO %I',a,owner_name);
EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION %s.enter_worker_v1(text,text,uuid,uuid,bigint,uuid,uuid,uuid,uuid,text,text,uuid) FROM PUBLIC',a);
FOR grant_row IN SELECT pg_catalog.pg_get_userbyid(x.grantee) grantee,x.is_grantable FROM pg_catalog.pg_proc p
 JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace CROSS JOIN LATERAL pg_catalog.aclexplode(p.proacl) x
 WHERE n.nspname=current_schema() AND p.proname='enter_worker_v1' AND x.grantee<>0 AND x.privilege_type='EXECUTE'
LOOP
 EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION %s.enter_worker_v1(text,text,uuid,uuid,bigint,uuid,uuid,uuid,uuid,text,text,uuid) TO %I%s',a,grant_row.grantee,CASE WHEN grant_row.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END);
END LOOP;
END $failure$;
COMMIT;
