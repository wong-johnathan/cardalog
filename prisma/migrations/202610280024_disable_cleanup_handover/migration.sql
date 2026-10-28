-- B6 repair: transaction-atomic moderation disable handover to the existing
-- B4 disable-cleanup recipe. Historical migrations remain unchanged.
BEGIN;
DO $install$
DECLARE a text:=pg_catalog.quote_ident(current_schema()); g text:=pg_catalog.quote_ident(current_schema()||'_guard'); j text:=pg_catalog.quote_ident(current_schema()||'_jobs'); base text; owner_name text; grant_row record;
BEGIN
  -- The moderation User trigger runs as the dedicated guard owner. Extend only
  -- its already-approved DISABLE_USER branch: the subject is derived from the
  -- locked report target and authority is issued only to exact cleanup-command
  -- registrations. The capability write is in the same transaction as disable
  -- and session revocation, so rollback/retry is atomic and idempotent.
  SELECT pg_catalog.pg_get_functiondef(p.oid),pg_catalog.pg_get_userbyid(p.proowner)
    INTO STRICT base,owner_name
    FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname=current_schema()||'_guard' AND p.proname='auth_admit_v1' AND p.pronargs=0;
  IF pg_catalog.strpos(base,'ELSIF TG_TABLE_NAME=''Session'' AND TG_OP=''UPDATE'' THEN')=0 THEN
    RAISE EXCEPTION '024 auth admit source mismatch';
  END IF;
  base:=pg_catalog.replace(base,
    'ELSIF TG_TABLE_NAME=''Session'' AND TG_OP=''UPDATE'' THEN',
    'IF coalesce(ok, false) THEN
      INSERT INTO '||j||'.subject_capability(login,subject_id)
      SELECT cmd.login,NEW.id FROM '||g||'.command cmd
       WHERE cmd.command=''DueDisabledCleanup.v1'' AND cmd.recipe=''DISABLE_CLEANUP'' AND cmd.revision=1
      ON CONFLICT DO NOTHING;
    END IF;
    ELSIF TG_TABLE_NAME=''Session'' AND TG_OP=''UPDATE'' THEN');
  EXECUTE base;
  EXECUTE pg_catalog.format('ALTER FUNCTION %I.auth_admit_v1() OWNER TO %I',current_schema()||'_guard',owner_name);
  EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION %I.auth_admit_v1() FROM PUBLIC',current_schema()||'_guard');
  FOR grant_row IN
    SELECT pg_catalog.pg_get_userbyid(x.grantee) grantee,x.is_grantable
      FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
      CROSS JOIN LATERAL pg_catalog.aclexplode(p.proacl) x
      WHERE n.nspname=current_schema()||'_guard' AND p.proname='auth_admit_v1'
        AND x.grantee<>0 AND x.privilege_type='EXECUTE'
  LOOP
    EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION %I.auth_admit_v1() TO %I%s',current_schema()||'_guard',grant_row.grantee,CASE WHEN grant_row.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END);
  END LOOP;

  -- Bounded completion of a durable handover. The caller can consume only its
  -- own exact-command capabilities. Locking the disabled User before proving
  -- no affected PENDING reservation remains serializes against confirm/deal
  -- entry and makes partial batches resumable.
  EXECUTE pg_catalog.replace(pg_catalog.replace(pg_catalog.replace($fn$
CREATE FUNCTION @a@.finish_cleanup_handover_v1(max_subjects integer) RETURNS integer LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $body$
DECLARE subject uuid; completed integer:=0;
BEGIN
  IF pg_catalog.current_setting('transaction_isolation')<>'read committed'
    OR max_subjects IS NULL OR max_subjects NOT BETWEEN 1 AND 100
  THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='FORBIDDEN'; END IF;
  IF NOT EXISTS(SELECT 1 FROM @g@.command WHERE login=session_user AND command='DueDisabledCleanup.v1' AND recipe='DISABLE_CLEANUP' AND revision=1) THEN RETURN 0; END IF;
  FOR subject IN
    SELECT c.subject_id FROM @j@.subject_capability c
     WHERE c.login=session_user ORDER BY c.subject_id LIMIT max_subjects
  LOOP
    PERFORM id FROM @a@."User" WHERE id=subject AND disabled_at IS NOT NULL FOR UPDATE;
    IF FOUND AND NOT EXISTS(SELECT 1 FROM @a@."Reservation" WHERE status='PENDING' AND subject IN (seller_id,buyer_id)) THEN
      DELETE FROM @j@.subject_capability WHERE login=session_user AND subject_id=subject;
      completed:=completed+1;
    END IF;
  END LOOP;
  RETURN completed;
END $body$;
REVOKE ALL ON FUNCTION @a@.finish_cleanup_handover_v1(integer) FROM PUBLIC;
$fn$,'@a@',a),'@g@',g),'@j@',j);
END $install$;
COMMIT;
