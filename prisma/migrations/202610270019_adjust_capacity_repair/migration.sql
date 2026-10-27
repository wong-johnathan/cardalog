-- Authorized forward repair. 001-018 remain immutable. No schema objects added.
-- Preserve the installed signature, security attributes, owner and restricted
-- entry grants; change only retained-pin capacity and the missing projection.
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
COMMIT;
