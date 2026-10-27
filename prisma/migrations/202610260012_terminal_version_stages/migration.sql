-- Preserve the locked initial version through PROCESSING. A callback cannot
-- compensate an earlier version jump at the terminal write and satisfy the seal.
BEGIN;
DO $install$
DECLARE a text:=pg_catalog.quote_ident(current_schema()); g text:=pg_catalog.quote_ident(current_schema()||'_guard');
BEGIN
EXECUTE pg_catalog.replace(pg_catalog.replace($ddl$
CREATE OR REPLACE FUNCTION @g@.admit_v1() RETURNS trigger LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE c @g@.context; v jsonb; o jsonb; item jsonb; admitted boolean:=false; expected jsonb;
BEGIN
 IF pg_catalog.current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION USING ERRCODE='0A000',MESSAGE='unsupported transaction isolation'; END IF;
 SELECT * INTO c FROM @g@.context WHERE xid=pg_catalog.pg_current_xact_id() AND backend=pg_catalog.pg_backend_pid() AND login=session_user;
 IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='mutation admission denied'; END IF;
 v:=CASE WHEN TG_OP='DELETE' THEN NULL ELSE pg_catalog.to_jsonb(NEW) END;
 o:=CASE WHEN TG_OP='INSERT' THEN NULL ELSE pg_catalog.to_jsonb(OLD) END;
 IF TG_OP='INSERT' AND TG_TABLE_NAME='MutationPrincipal' AND c.phase='AUTH_LOCKED' THEN expected:=pg_catalog.jsonb_build_object('id',c.principal,'kind','USER','user_id',c.actor,'service_name',NULL);
 ELSIF TG_OP='INSERT' AND TG_TABLE_NAME='StockVersion' AND c.phase='STOCK_BOOTSTRAP'
  AND EXISTS(SELECT 1 FROM @g@.member_stock WHERE xid=c.xid AND owner_id=(v->>'user_id')::uuid AND variant=(v->>'variant_id')::uuid) THEN expected:=pg_catalog.jsonb_build_object('user_id',(v->>'user_id')::uuid,'variant_id',c.variant,'version',0); END IF;
 IF expected IS NOT NULL AND v=expected THEN
  DELETE FROM @g@.ticket WHERE xid=c.xid AND relation_name=TG_TABLE_NAME AND operation=TG_OP AND tuple=v;
  IF FOUND THEN RETURN NEW; END IF;
 END IF;
 IF c.phase<>'READY' OR NOT EXISTS(SELECT 1 FROM @g@.command WHERE login=session_user AND command=c.command AND recipe=c.recipe AND revision=1)
  OR NOT EXISTS(SELECT 1 FROM @g@.permission WHERE recipe=c.recipe AND relation_name=TG_TABLE_NAME AND operation=TG_OP) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='mutation admission denied'; END IF;
 IF TG_TABLE_NAME='MutationReceipt' AND TG_OP='INSERT' THEN
  admitted:=c.fresh_receipt IS NULL AND NEW.id=c.proposed_receipt AND NEW.principal_id=c.principal AND NEW.command=c.command AND NEW.client_key=c.client_key AND NEW.payload_hash=c.payload_hash;
 ELSIF TG_TABLE_NAME='Listing' AND c.recipe='LISTING' THEN
  admitted:=TG_OP IN ('INSERT','UPDATE','DELETE');
  FOR item IN SELECT x FROM pg_catalog.jsonb_array_elements(pg_catalog.jsonb_build_array(o,v)) x WHERE x<>'null'::jsonb LOOP
   IF (item->>'seller_id')::uuid<>c.owner_id OR (item->>'variant_id')::uuid<>c.variant OR NOT EXISTS(SELECT 1 FROM @g@.member_stock WHERE xid=c.xid AND owner_id=(item->>'seller_id')::uuid AND variant=(item->>'variant_id')::uuid)
    OR NOT ((item->>'id')::uuid=c.proposed_receipt OR EXISTS(SELECT 1 FROM @g@.member_row WHERE xid=c.xid AND relation_name='Listing' AND id=(item->>'id')::uuid)) THEN admitted:=false; END IF;
  END LOOP;
  IF TG_OP='INSERT' AND NEW.id<>c.proposed_receipt THEN admitted:=false; END IF;
  IF TG_OP='UPDATE' AND (NEW.id<>OLD.id OR NEW.seller_id<>OLD.seller_id OR NEW.variant_id<>OLD.variant_id OR NEW.condition<>OLD.condition) THEN admitted:=false; END IF;
 ELSIF TG_TABLE_NAME='StockVersion' AND TG_OP='UPDATE' AND c.recipe IN ('LISTING','COMPLETE') THEN
  admitted:=NEW.user_id=OLD.user_id AND NEW.variant_id=OLD.variant_id AND NEW.variant_id=c.variant AND NEW.version=OLD.version+1
   AND EXISTS(SELECT 1 FROM @g@.member_stock WHERE xid=c.xid AND owner_id=NEW.user_id AND variant=NEW.variant_id AND initial_version=OLD.version);
 ELSIF TG_TABLE_NAME='StockAdjustment' AND TG_OP='INSERT' AND c.recipe='ADJUSTMENT' THEN
  admitted:=NEW.id=c.proposed_receipt AND NEW.created_receipt_id=c.proposed_receipt AND NEW.user_id=c.owner_id AND NEW.actor_id=c.actor;
 ELSIF TG_TABLE_NAME='Outbox' AND TG_OP='INSERT' THEN
  admitted:=NEW.id=c.proposed_receipt AND NEW.event_ordinal=0 AND NEW.status='PENDING' AND NEW.attempts=0 AND NEW.payload='{}'::jsonb
   AND ((c.recipe IN ('ADJUSTMENT','OUTBOX') AND NEW.effect_id=c.proposed_receipt AND NEW.effect_type='Fixture' AND NEW.event_type='Fixture')
    OR (c.recipe='COMPLETE' AND NEW.effect_id=c.target AND NEW.effect_type='Reservation' AND NEW.event_type='Completed'));
 ELSIF c.recipe='COMPLETE' THEN
  IF TG_TABLE_NAME='Reservation' AND TG_OP='UPDATE' THEN
   admitted:=OLD.id=c.target AND NEW.id=c.target AND OLD.seller_id=c.owner_id AND OLD.buyer_id=c.buyer AND OLD.variant_id=c.variant AND OLD.listing_id=c.listing AND OLD.current_revision_id=c.revision_id
    AND (o-ARRAY['status','completed_at','completed_cause','version'])=(v-ARRAY['status','completed_at','completed_cause','version'])
    AND OLD.version=(SELECT initial_version FROM @g@.member_row WHERE xid=c.xid AND relation_name='Reservation' AND id=OLD.id)
    AND ((OLD.status='PENDING' AND NEW.status='PROCESSING' AND NEW.version=OLD.version) OR (OLD.status='PROCESSING' AND NEW.status='COMPLETED'))
    AND EXISTS(SELECT 1 FROM @g@.member_row WHERE xid=c.xid AND relation_name='Reservation' AND id=OLD.id);
  ELSIF TG_TABLE_NAME='Lot' AND TG_OP='UPDATE' THEN
   admitted:=OLD.user_id=c.owner_id AND OLD.variant_id=c.variant AND (o-ARRAY['quantity','version'])=(v-ARRAY['quantity','version'])
    AND NEW.version=OLD.version+1 AND NEW.quantity<OLD.quantity
    AND EXISTS(SELECT 1 FROM @g@.member_row m WHERE xid=c.xid AND relation_name='Lot' AND id=OLD.id AND initial_version=OLD.version
     AND NEW.quantity=m.initial_quantity-(SELECT sum(quantity) FROM @a@."ReservationAllocation" WHERE reservation_id=c.target AND revision_id=c.revision_id AND lot_id=OLD.id))
    AND EXISTS(SELECT 1 FROM @a@."ReservationAllocation" WHERE reservation_id=c.target AND revision_id=c.revision_id AND lot_id=OLD.id);
  ELSIF TG_TABLE_NAME='Lot' AND TG_OP='INSERT' THEN
   admitted:=NEW.user_id=c.buyer AND NEW.variant_id=c.variant AND NEW.source_tx_id=c.proposed_receipt
    AND EXISTS(SELECT 1 FROM @g@.member_stock WHERE xid=c.xid AND owner_id=NEW.user_id AND variant=NEW.variant_id)
    AND EXISTS(SELECT 1 FROM @a@."Transfer" WHERE id=NEW.source_tx_id AND reservation_id=c.target AND created_receipt_id=c.proposed_receipt);
  ELSIF TG_TABLE_NAME='Transfer' AND TG_OP='INSERT' THEN
   admitted:=NEW.id=c.proposed_receipt AND NEW.created_receipt_id=c.proposed_receipt AND NEW.reservation_id=c.target AND NEW.reservation_revision_id=c.revision_id AND NEW.from_user_id=c.owner_id AND NEW.to_user_id=c.buyer AND NEW.variant_id=c.variant;
  ELSIF TG_TABLE_NAME='SaleAllocation' AND TG_OP='INSERT' THEN
   admitted:=NEW.transfer_id=c.proposed_receipt AND NEW.variant_id=c.variant
    AND EXISTS(SELECT 1 FROM @a@."ReservationAllocation" WHERE id=NEW.reservation_allocation_id AND reservation_id=c.target AND revision_id=c.revision_id AND lot_id=NEW.lot_id)
    AND EXISTS(SELECT 1 FROM @g@.member_row WHERE xid=c.xid AND relation_name='Lot' AND id=NEW.lot_id);
  ELSIF TG_TABLE_NAME='LedgerEntry' AND TG_OP='INSERT' THEN
   admitted:=NEW.user_id=c.owner_id AND NEW.reservation_id=c.target AND NEW.transfer_id=c.proposed_receipt AND NEW.variant_id=c.variant AND NEW.kind='SALE';
  END IF;
 END IF;
 IF NOT coalesce(admitted,false) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='mutation scope denied'; END IF;
 IF TG_OP='DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
END $fn$;

$ddl$,'@a@',a),'@g@',g);
END $install$;
COMMIT;
