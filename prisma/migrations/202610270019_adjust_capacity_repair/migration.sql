-- Authorized forward repair. 001-018 remain immutable. No schema objects added.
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
COMMIT;
