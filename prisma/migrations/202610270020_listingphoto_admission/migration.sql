-- B5 listings/photos: extend the closed LISTING admission to ListingPhoto.
-- Forward-only; 001-019 remain byte-identical. No table/column/index/type or
-- constraint change: ListingPhoto already carries the frozen guard_admit trigger
-- (installed for every table in 006) and its CHECK constraints. This migration
-- only (a) registers the three LISTING-recipe permissions, (b) records the
-- photo effect so seal can see a non-empty effect set, and (c) admits/seals
-- ListingPhoto rows scoped to the LISTING owner+variant. Security posture is
-- re-asserted: owner-only, no EXECUTE to PUBLIC, existing restricted grants
-- preserved. Mirrors the 016/017/019 pg_get_functiondef + string-replacement
-- extension of admit_v1/seal_write_v1.
BEGIN;
DO $install$
DECLARE
  a text := pg_catalog.quote_ident(current_schema());
  g text := pg_catalog.quote_ident(current_schema() || '_guard');
  base text;
  owner_name text;
  grant_row record;
BEGIN
  -- (1) LISTING-recipe permissions for the photo table.
  EXECUTE 'INSERT INTO '||g||'.permission(recipe,relation_name,operation) VALUES '
    ||'(''LISTING'',''ListingPhoto'',''INSERT''),(''LISTING'',''ListingPhoto'',''UPDATE''),(''LISTING'',''ListingPhoto'',''DELETE'')';

  -- (2) Record the photo effect; seal_write_v1 requires effects>0.
  EXECUTE pg_catalog.format('CREATE TRIGGER guard_effect AFTER INSERT OR UPDATE OR DELETE ON %s."ListingPhoto" FOR EACH ROW EXECUTE FUNCTION %s.effect_v1()', a, g);

  -- (3) Extend admit_v1 with an owner+variant scoped ListingPhoto branch.
  SELECT pg_catalog.pg_get_functiondef(p.oid), pg_catalog.pg_get_userbyid(p.proowner)
    INTO STRICT base, owner_name
    FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname=current_schema()||'_guard' AND p.proname='admit_v1' AND p.pronargs=0;
  IF pg_catalog.strpos(base,' IF c.phase<>''READY''')=0 THEN RAISE EXCEPTION '020 admit source mismatch'; END IF;
  base := pg_catalog.replace(base,' IF c.phase<>''READY''',
    ' IF c.recipe=''LISTING'' AND TG_TABLE_NAME=''ListingPhoto'' AND c.phase=''READY'' THEN
   IF NOT EXISTS(SELECT 1 FROM '||g||'.command WHERE login=session_user AND command=c.command AND recipe=c.recipe AND revision=1)
    OR NOT EXISTS(SELECT 1 FROM '||g||'.permission WHERE recipe=c.recipe AND relation_name=TG_TABLE_NAME AND operation=TG_OP) THEN
    RAISE EXCEPTION USING ERRCODE=''42501'',MESSAGE=''listingphoto admission denied''; END IF;
   IF TG_OP=''INSERT'' THEN
    IF NEW.id<>c.proposed_receipt OR NOT EXISTS(SELECT 1 FROM '||g||'.member_row WHERE xid=c.xid AND relation_name=''Listing'' AND id=NEW.listing_id) THEN
     RAISE EXCEPTION USING ERRCODE=''42501'',MESSAGE=''listingphoto scope denied''; END IF;
   ELSIF TG_OP=''UPDATE'' THEN
    IF NEW.id<>OLD.id OR NEW.listing_id<>OLD.listing_id OR NEW.object_key<>OLD.object_key
     OR NOT EXISTS(SELECT 1 FROM '||g||'.member_row WHERE xid=c.xid AND relation_name=''Listing'' AND id=OLD.listing_id) THEN
     RAISE EXCEPTION USING ERRCODE=''42501'',MESSAGE=''listingphoto scope denied''; END IF;
   ELSIF TG_OP=''DELETE'' THEN
    IF NOT EXISTS(SELECT 1 FROM '||g||'.member_row WHERE xid=c.xid AND relation_name=''Listing'' AND id=OLD.listing_id) THEN
     RAISE EXCEPTION USING ERRCODE=''42501'',MESSAGE=''listingphoto scope denied''; END IF;
   END IF;
   IF TG_OP=''DELETE'' THEN RETURN OLD; ELSE RETURN NEW; END IF;
  END IF;
  IF c.phase<>''READY''');
  EXECUTE base;
  EXECUTE pg_catalog.format('ALTER FUNCTION %I.admit_v1() OWNER TO %I', current_schema()||'_guard', owner_name);
  EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION %I.admit_v1() FROM PUBLIC', current_schema()||'_guard');
  FOR grant_row IN
    SELECT pg_catalog.pg_get_userbyid(x.grantee) grantee, x.is_grantable
    FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
    CROSS JOIN LATERAL pg_catalog.aclexplode(p.proacl) x
    WHERE n.nspname=current_schema()||'_guard' AND p.proname='admit_v1' AND x.grantee<>0 AND x.privilege_type='EXECUTE'
  LOOP
    EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION %I.admit_v1() TO %I%s', current_schema()||'_guard', grant_row.grantee, CASE WHEN grant_row.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END);
  END LOOP;

  -- (4) Extend seal_domain_v1's LISTING branch to seal a ListingPhoto receipt
  -- (seal_write_v1 dispatches LISTING to seal_domain_v1 after the deal/cleanup
  -- recipe forks; the LISTING truth checks live in seal_domain_v1).
  SELECT pg_catalog.pg_get_functiondef(p.oid), pg_catalog.pg_get_userbyid(p.proowner)
    INTO STRICT base, owner_name
    FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname=current_schema() AND p.proname='seal_domain_v1' AND p.pronargs=1;
  IF pg_catalog.strpos(base,'r.resource_kind<>''Listing'' OR r.outcome<>''ACCEPTED''')=0 THEN RAISE EXCEPTION '020 seal source mismatch'; END IF;
  base := pg_catalog.replace(base,'r.resource_kind<>''Listing'' OR r.outcome<>''ACCEPTED''',
    'r.resource_kind=''ListingPhoto'' THEN
   IF r.outcome<>''ACCEPTED'' OR r.result_version<>0
    OR NOT EXISTS(SELECT 1 FROM '||g||'.effect_row WHERE xid=c.xid AND relation_name=''ListingPhoto'' AND id=r.resource_id)
    OR NOT EXISTS(SELECT 1 FROM '||a||'."ListingPhoto" p JOIN '||a||'."Listing" l ON l.id=p.listing_id WHERE p.id=r.resource_id AND l.seller_id=c.owner_id AND l.variant_id=c.variant) THEN
    RAISE EXCEPTION USING ERRCODE=''23514'',MESSAGE=''mutation truth mismatch''; END IF;
  ELSIF r.resource_kind<>''Listing'' OR r.outcome<>''ACCEPTED''');
  EXECUTE base;
  EXECUTE pg_catalog.format('ALTER FUNCTION %I.seal_domain_v1(uuid) OWNER TO %I', current_schema(), owner_name);
  EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION %I.seal_domain_v1(uuid) FROM PUBLIC', current_schema());
  FOR grant_row IN
    SELECT pg_catalog.pg_get_userbyid(x.grantee) grantee, x.is_grantable
    FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
    CROSS JOIN LATERAL pg_catalog.aclexplode(p.proacl) x
    WHERE n.nspname=current_schema() AND p.proname='seal_domain_v1' AND x.grantee<>0 AND x.privilege_type='EXECUTE'
  LOOP
    EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION %I.seal_domain_v1(uuid) TO %I%s', current_schema(), grant_row.grantee, CASE WHEN grant_row.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END);
  END LOOP;
END $install$;
COMMIT;
