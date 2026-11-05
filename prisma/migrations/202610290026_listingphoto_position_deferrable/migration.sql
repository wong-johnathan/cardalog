-- F3: change only position uniqueness timing; no application routine changes.
-- One retained-ID UPDATE may permute all 15 positions at statement end.
-- Keep logical @@unique in Prisma; never schema-push over this SQL contract.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';
LOCK TABLE "ListingPhoto" IN ACCESS EXCLUSIVE MODE;
DO $install$
DECLARE
  target oid := '"ListingPhoto"'::regclass;
  old_constraint pg_catalog.pg_constraint;
  before_constraints jsonb;
  after_constraints jsonb;
  key_columns smallint[];
  installed integer;
BEGIN
  SELECT ARRAY_AGG(attnum ORDER BY CASE attname WHEN 'listing_id' THEN 0 ELSE 1 END)::smallint[]
    INTO key_columns FROM pg_catalog.pg_attribute
    WHERE attrelid=target AND attname IN ('listing_id','position') AND NOT attisdropped AND attnotnull;
  IF cardinality(key_columns)<>2 THEN RAISE EXCEPTION '026 position columns drift'; END IF;
  SELECT * INTO STRICT old_constraint FROM pg_catalog.pg_constraint
    WHERE conrelid=target AND conname='ListingPhoto_listing_id_position_key';
  IF old_constraint.contype<>'u' OR old_constraint.conkey<>key_columns
    OR old_constraint.condeferrable OR old_constraint.condeferred OR NOT old_constraint.convalidated
    OR pg_catalog.pg_get_constraintdef(old_constraint.oid)<>'UNIQUE (listing_id, "position")' THEN
    RAISE EXCEPTION '026 predecessor constraint drift';
  END IF;
  IF NOT EXISTS(SELECT 1 FROM pg_catalog.pg_index i JOIN pg_catalog.pg_class r ON r.oid=i.indexrelid
    JOIN pg_catalog.pg_am am ON am.oid=r.relam WHERE i.indexrelid=old_constraint.conindid
      AND i.indisunique AND i.indisvalid AND i.indisready AND i.indimmediate AND NOT i.indisprimary
      AND i.indnkeyatts=2 AND i.indnatts=2 AND i.indexprs IS NULL AND i.indpred IS NULL
      AND i.indkey::text=array_to_string(key_columns,' ') AND am.amname='btree') THEN
    RAISE EXCEPTION '026 predecessor index drift';
  END IF;
  IF EXISTS(SELECT 1 FROM pg_catalog.pg_index WHERE indrelid=target AND indisunique
    AND indexrelid<>old_constraint.conindid AND indkey::text=array_to_string(key_columns,' ')) THEN
    RAISE EXCEPTION '026 extra position uniqueness';
  END IF;
  -- Existing framework ledger, when present, must attest the accepted025 input.
  IF pg_catalog.to_regclass('"_prisma_migrations"') IS NOT NULL THEN
    EXECUTE 'SELECT count(*) FROM "_prisma_migrations" WHERE migration_name=$1 AND checksum=$2 AND finished_at IS NOT NULL AND rolled_back_at IS NULL'
      INTO installed USING '202610290025_deletion_compaction','710eb814a55e153df202416caf40ffbd7a7d1b5938138e85c102d4ebda1adad0';
    IF installed<>1 THEN RAISE EXCEPTION '026 predecessor ledger mismatch'; END IF;
  END IF;
  SELECT jsonb_agg(jsonb_build_array(conname,pg_catalog.pg_get_constraintdef(oid)) ORDER BY conname)
    INTO before_constraints FROM pg_catalog.pg_constraint
    WHERE conrelid=target AND oid<>old_constraint.oid;
  ALTER TABLE "ListingPhoto" DROP CONSTRAINT "ListingPhoto_listing_id_position_key" RESTRICT;
  ALTER TABLE "ListingPhoto" ADD CONSTRAINT "ListingPhoto_listing_id_position_key"
    UNIQUE (listing_id,position) DEFERRABLE INITIALLY IMMEDIATE;
  IF NOT EXISTS(SELECT 1 FROM pg_catalog.pg_constraint c JOIN pg_catalog.pg_index i ON i.indexrelid=c.conindid
    WHERE c.conrelid=target AND c.conname='ListingPhoto_listing_id_position_key'
      AND c.contype='u' AND c.conkey=key_columns AND c.condeferrable AND NOT c.condeferred AND c.convalidated
      AND i.indisunique AND i.indisvalid AND i.indisready AND NOT i.indimmediate
      AND i.indnkeyatts=2 AND i.indnatts=2 AND i.indexprs IS NULL AND i.indpred IS NULL
      AND i.indkey::text=array_to_string(key_columns,' ')) THEN
    RAISE EXCEPTION '026 installed constraint mismatch';
  END IF;
  SELECT jsonb_agg(jsonb_build_array(conname,pg_catalog.pg_get_constraintdef(oid)) ORDER BY conname)
    INTO after_constraints FROM pg_catalog.pg_constraint
    WHERE conrelid=target AND conname<>'ListingPhoto_listing_id_position_key';
  IF before_constraints IS DISTINCT FROM after_constraints THEN RAISE EXCEPTION '026 unrelated constraint drift'; END IF;
END $install$;
COMMIT;
