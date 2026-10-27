-- writer-boundary-r2, first installation slice. No cluster-global roles, runtime
-- grants or admission recipes are created here. B9 must provision distinct
-- validator owners before enabling writers. Gates/lifecycle are NOT installed
-- by this slice: this is not a deployable writer-boundary completion.
BEGIN;
-- Freeze every legacy body to this installation's trusted application schema.
-- This DDL-only loop uses catalogued, closed names, never runtime identifiers.
DO $install$
DECLARE
 app_schema text := current_schema();
 function_name text;
 relation_name text;
 body text;
BEGIN
 FOREACH function_name IN ARRAY ARRAY[
  'immutable_evidence','stable_reservation','stable_lot','validate_domain_final',
  'validate_source_identity','validate_source_targets_final',
  'validate_lot_cost_audit','validate_retention_final'] LOOP
  SELECT p.prosrc INTO STRICT body FROM pg_catalog.pg_proc p
  JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
  WHERE n.nspname=app_schema AND p.proname=function_name AND p.pronargs=0;
  FOREACH relation_name IN ARRAY ARRAY[
   'ReservationRevision','ReservationAllocation','Reservation','Lot','Listing',
   'Transfer','LedgerEntry','SaleAllocation','StockAdjustmentAllocation',
   'StockAdjustment','CostCorrection','SourceIdentity','Card','Printing','Variant',
   'RetainedEvidence','DeletionRecord','User','Session','AuthToken','UserProfile',
   'ShareSetting','PreferredGame','CostProvenance'] LOOP
   body := pg_catalog.replace(body,pg_catalog.format('%I',relation_name),
    pg_catalog.format('%I.%I',app_schema,relation_name));
  END LOOP;
  EXECUTE pg_catalog.format(
   'CREATE OR REPLACE FUNCTION %I.%I() RETURNS trigger LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path=pg_catalog,%I,pg_temp AS %L',
   app_schema,function_name,app_schema,body);
 END LOOP;
 EXECUTE pg_catalog.format('ALTER FUNCTION %I.valid_cost(bigint,%I."CostProvenance") SECURITY INVOKER',app_schema,app_schema);
 EXECUTE pg_catalog.format('ALTER FUNCTION %I.valid_cost(bigint,%I."CostProvenance") SET search_path=pg_catalog,%I,pg_temp',app_schema,app_schema,app_schema);
END $install$;

-- The kernel and every future privileged entry must call this before any
-- authority/locks. It reads the actual server property, not an app-set GUC.
CREATE FUNCTION require_read_committed_v1() RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY INVOKER
SET search_path=pg_catalog
AS $isolation$
BEGIN
 IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
  RAISE EXCEPTION USING ERRCODE='0A000', MESSAGE='unsupported transaction isolation';
 END IF;
END $isolation$;

DO $acl$
DECLARE app_schema text := current_schema();
BEGIN
 EXECUTE pg_catalog.format('REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA %I FROM PUBLIC',app_schema);
 -- Global PUBLIC EXECUTE defaults cannot be subtracted with IN SCHEMA ACLs.
 -- Dedicated future creators use configureDedicatedFunctionCreator first.
 -- Never mutate a shared installer's global defaults from a schema migration.
END $acl$;
COMMIT;
