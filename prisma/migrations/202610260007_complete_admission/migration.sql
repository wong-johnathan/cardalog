-- Append-only fixed COMPLETE foundation. No product command or runtime role is
-- registered here. Scope is derived from one persisted Reservation, not arrays.
BEGIN;
DO $install$
DECLARE a text:=pg_catalog.quote_ident(current_schema());
 g text:=pg_catalog.quote_ident(current_schema()||'_guard'); t text;
BEGIN
EXECUTE pg_catalog.replace(pg_catalog.replace($ddl$
ALTER TABLE @g@.command DROP CONSTRAINT command_recipe_check;
ALTER TABLE @g@.command ADD CHECK(recipe IN ('LISTING','ADJUSTMENT','OUTBOX','COMPLETE'));
ALTER TABLE @g@.context ADD COLUMN target uuid, ADD COLUMN buyer uuid, ADD COLUMN listing uuid, ADD COLUMN revision_id uuid;
ALTER TABLE @g@.member_stock ADD COLUMN initial_version integer;
ALTER TABLE @g@.member_row ADD COLUMN initial_quantity integer, ADD COLUMN initial_version integer;
INSERT INTO @g@.permission VALUES
 ('COMPLETE','Reservation','UPDATE'),('COMPLETE','Lot','INSERT'),('COMPLETE','Lot','UPDATE'),
 ('COMPLETE','Transfer','INSERT'),('COMPLETE','SaleAllocation','INSERT'),('COMPLETE','LedgerEntry','INSERT'),
 ('COMPLETE','StockVersion','UPDATE'),('COMPLETE','MutationReceipt','INSERT'),('COMPLETE','Outbox','INSERT');

CREATE OR REPLACE FUNCTION @a@.enter_auth_v1(cmd text, actor_id uuid, session_id uuid, owner_id uuid, variant_id uuid, delivery_key text, request_hash text, receipt_id uuid)
 RETURNS uuid LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE recipe_name text; pid uuid; disabled timestamptz;
BEGIN
 IF pg_catalog.current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION USING ERRCODE='0A000',MESSAGE='unsupported transaction isolation'; END IF;
 IF EXISTS(SELECT 1 FROM @g@.context WHERE xid=pg_catalog.pg_current_xact_id()) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='mutation reentry denied'; END IF;
 SELECT recipe INTO recipe_name FROM @g@.command WHERE login=session_user AND command=cmd AND revision=1;
 IF NOT FOUND OR recipe_name NOT IN ('LISTING','ADJUSTMENT','OUTBOX') OR actor_id IS NULL OR actor_id IS DISTINCT FROM owner_id OR variant_id IS NULL OR receipt_id IS NULL
  OR delivery_key IS NULL OR octet_length(delivery_key) NOT BETWEEN 1 AND 128 OR request_hash IS NULL OR request_hash !~ '^[0-9a-f]{64}$' THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='mutation command denied'; END IF;
 SELECT disabled_at INTO disabled FROM @a@."User" WHERE id=actor_id FOR UPDATE;
 IF NOT FOUND OR disabled IS NOT NULL THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='FORBIDDEN'; END IF;
 IF NOT EXISTS(SELECT 1 FROM @a@."Session" WHERE id=session_id AND user_id=actor_id AND revoked_at IS NULL AND expires_at>pg_catalog.clock_timestamp()) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='FORBIDDEN'; END IF;
 SELECT id INTO pid FROM @a@."MutationPrincipal" WHERE user_id=actor_id AND kind='USER';
 IF pid IS NULL THEN pid:=pg_catalog.gen_random_uuid(); END IF;
 SET CONSTRAINTS @g@.guard_lifecycle DEFERRED;
 INSERT INTO @g@.context(xid,backend,login,command,recipe,phase,actor,owner_id,variant,principal,client_key,payload_hash,proposed_receipt)
 VALUES(pg_catalog.pg_current_xact_id(),pg_catalog.pg_backend_pid(),session_user,cmd,recipe_name,'AUTH_LOCKED',actor_id,owner_id,variant_id,pid,delivery_key,request_hash,receipt_id);
 INSERT INTO @g@.member_user VALUES(pg_catalog.pg_current_xact_id(),actor_id);
 IF NOT EXISTS(SELECT 1 FROM @a@."MutationPrincipal" WHERE id=pid) THEN
  INSERT INTO @g@.ticket VALUES(pg_catalog.pg_current_xact_id(),'MutationPrincipal','INSERT',pg_catalog.jsonb_build_object('id',pid,'kind','USER','user_id',actor_id,'service_name',NULL));
  INSERT INTO @a@."MutationPrincipal"(id,kind,user_id) VALUES(pid,'USER',actor_id);
  DELETE FROM @g@.ticket WHERE xid=pg_catalog.pg_current_xact_id();
 END IF;
 PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(pid::text||':'||cmd||':'||delivery_key,1));
 RETURN pid;
END $fn$;

CREATE FUNCTION @a@.enter_complete_v1(cmd text, actor_id uuid, session_id uuid, reservation_id uuid, expected_seller uuid, expected_buyer uuid, expected_variant uuid, delivery_key text, request_hash text, receipt_id uuid)
 RETURNS uuid LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
#variable_conflict use_variable
DECLARE seller uuid; buyer_id uuid; variant_id uuid; listing_id uuid; v_revision uuid; uid uuid; disabled timestamptz; pid uuid;
BEGIN
 IF pg_catalog.current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION USING ERRCODE='0A000',MESSAGE='unsupported transaction isolation'; END IF;
 IF EXISTS(SELECT 1 FROM @g@.context WHERE xid=pg_catalog.pg_current_xact_id()) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='mutation reentry denied'; END IF;
 IF NOT EXISTS(SELECT 1 FROM @g@.command WHERE login=session_user AND command=cmd AND recipe='COMPLETE' AND revision=1)
  OR actor_id IS NULL OR reservation_id IS NULL OR receipt_id IS NULL OR delivery_key IS NULL OR octet_length(delivery_key) NOT BETWEEN 1 AND 128 OR request_hash IS NULL OR request_hash !~ '^[0-9a-f]{64}$' THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='mutation command denied'; END IF;
 SELECT seller_id,r.buyer_id,r.variant_id,r.listing_id,current_revision_id INTO seller,buyer_id,variant_id,listing_id,v_revision FROM @a@."Reservation" r WHERE id=reservation_id;
 IF NOT FOUND OR seller=buyer_id OR seller IS DISTINCT FROM expected_seller OR buyer_id IS DISTINCT FROM expected_buyer OR variant_id IS DISTINCT FROM expected_variant OR actor_id NOT IN (seller,buyer_id) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='mutation scope denied'; END IF;
 -- Complete sorted User set BEFORE delivery, stock, or domain row locks.
 FOR uid IN SELECT id FROM @a@."User" WHERE id IN (seller,buyer_id) ORDER BY id FOR UPDATE LOOP
  SELECT disabled_at INTO disabled FROM @a@."User" WHERE id=uid;
  IF disabled IS NOT NULL THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='FORBIDDEN'; END IF;
 END LOOP;
 IF NOT EXISTS(SELECT 1 FROM @a@."User" WHERE id=seller) OR NOT EXISTS(SELECT 1 FROM @a@."User" WHERE id=buyer_id)
  OR NOT EXISTS(SELECT 1 FROM @a@."Session" WHERE id=session_id AND user_id=actor_id AND revoked_at IS NULL AND expires_at>pg_catalog.clock_timestamp()) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='FORBIDDEN'; END IF;
 -- Fresh command snapshot after waits; never append a newly discovered User.
 IF NOT EXISTS(SELECT 1 FROM @a@."Reservation" r WHERE id=reservation_id AND seller_id=seller AND r.buyer_id=buyer_id AND r.variant_id=variant_id AND r.listing_id=listing_id AND current_revision_id=v_revision) THEN RAISE EXCEPTION USING ERRCODE='40001',MESSAGE='LOCK_PLAN_CHANGED'; END IF;
 SELECT id INTO pid FROM @a@."MutationPrincipal" WHERE user_id=actor_id AND kind='USER';
 IF pid IS NULL THEN pid:=pg_catalog.gen_random_uuid(); END IF;
 SET CONSTRAINTS @g@.guard_lifecycle DEFERRED;
 INSERT INTO @g@.context(xid,backend,login,command,recipe,phase,actor,owner_id,variant,principal,client_key,payload_hash,proposed_receipt,target,buyer,listing,revision_id)
 VALUES(pg_catalog.pg_current_xact_id(),pg_catalog.pg_backend_pid(),session_user,cmd,'COMPLETE','AUTH_LOCKED',actor_id,seller,variant_id,pid,delivery_key,request_hash,receipt_id,reservation_id,buyer_id,listing_id,v_revision);
 INSERT INTO @g@.member_user SELECT pg_catalog.pg_current_xact_id(),id FROM @a@."User" WHERE id IN (seller,buyer_id);
 IF NOT EXISTS(SELECT 1 FROM @a@."MutationPrincipal" WHERE id=pid) THEN
  INSERT INTO @g@.ticket VALUES(pg_catalog.pg_current_xact_id(),'MutationPrincipal','INSERT',pg_catalog.jsonb_build_object('id',pid,'kind','USER','user_id',actor_id,'service_name',NULL));
  INSERT INTO @a@."MutationPrincipal"(id,kind,user_id) VALUES(pid,'USER',actor_id);
  DELETE FROM @g@.ticket WHERE xid=pg_catalog.pg_current_xact_id();
 END IF;
 PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(pid::text||':'||cmd||':'||delivery_key,1));
 RETURN pid;
END $fn$;

CREATE OR REPLACE FUNCTION @a@.prepare_write_v1() RETURNS void LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE c @g@.context; n integer; row_id uuid; uid uuid;
BEGIN
 IF pg_catalog.current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION USING ERRCODE='0A000',MESSAGE='unsupported transaction isolation'; END IF;
 SELECT * INTO c FROM @g@.context WHERE xid=pg_catalog.pg_current_xact_id() AND backend=pg_catalog.pg_backend_pid() AND login=session_user AND phase='AUTH_LOCKED';
 IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='mutation phase denied'; END IF;
 IF EXISTS(SELECT 1 FROM @a@."MutationReceipt" WHERE principal_id=c.principal AND command=c.command AND client_key=c.client_key) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='receipt recovery required'; END IF;
 FOR uid IN SELECT id FROM @g@.member_user WHERE xid=c.xid AND (id=c.owner_id OR c.recipe='COMPLETE') ORDER BY id LOOP
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(uid::text||':'||c.variant::text,0));
  INSERT INTO @g@.member_stock(xid,owner_id,variant) VALUES(c.xid,uid,c.variant);
 END LOOP;
 UPDATE @g@.context SET phase='STOCK_BOOTSTRAP' WHERE xid=c.xid;
 FOR uid IN SELECT owner_id FROM @g@.member_stock WHERE xid=c.xid ORDER BY owner_id LOOP
  INSERT INTO @g@.ticket VALUES(c.xid,'StockVersion','INSERT',pg_catalog.jsonb_build_object('user_id',uid,'variant_id',c.variant,'version',0));
  INSERT INTO @a@."StockVersion"(user_id,variant_id,version) VALUES(uid,c.variant,0) ON CONFLICT DO NOTHING;
  DELETE FROM @g@.ticket WHERE xid=c.xid;
  SELECT version INTO STRICT n FROM @a@."StockVersion" WHERE user_id=uid AND variant_id=c.variant FOR UPDATE;
  UPDATE @g@.member_stock SET initial_version=n WHERE xid=c.xid AND owner_id=uid;
  IF uid=c.owner_id THEN UPDATE @g@.context SET initial_stock_version=n WHERE xid=c.xid; END IF;
 END LOOP;
 SELECT (SELECT count(*) FROM @a@."Listing" WHERE seller_id=c.owner_id AND variant_id=c.variant)
  +(SELECT count(*) FROM @a@."Reservation" WHERE seller_id=c.owner_id AND variant_id=c.variant)
  +(SELECT count(*) FROM @a@."Lot" WHERE user_id IN (c.owner_id,c.buyer) AND variant_id=c.variant) INTO n;
 IF n>10000 THEN RAISE EXCEPTION USING ERRCODE='54000',MESSAGE='mutation scope too large'; END IF;
 FOR row_id IN SELECT id FROM @a@."Listing" WHERE seller_id=c.owner_id AND variant_id=c.variant ORDER BY id FOR UPDATE LOOP INSERT INTO @g@.member_row(xid,relation_name,id) VALUES(c.xid,'Listing',row_id); END LOOP;
 FOR row_id IN SELECT id FROM @a@."Reservation" WHERE seller_id=c.owner_id AND variant_id=c.variant ORDER BY id FOR UPDATE LOOP INSERT INTO @g@.member_row(xid,relation_name,id) VALUES(c.xid,'Reservation',row_id); END LOOP;
 FOR row_id IN SELECT id FROM @a@."Lot" WHERE user_id IN (c.owner_id,c.buyer) AND variant_id=c.variant ORDER BY acquired_at,fifo_tie_id,id FOR UPDATE LOOP
  INSERT INTO @g@.member_row SELECT c.xid,'Lot',id,quantity,version FROM @a@."Lot" WHERE id=row_id;
 END LOOP;
 IF c.recipe='COMPLETE' AND NOT EXISTS(SELECT 1 FROM @a@."Reservation" WHERE id=c.target AND seller_id=c.owner_id AND buyer_id=c.buyer AND variant_id=c.variant AND listing_id=c.listing AND current_revision_id=c.revision_id) THEN RAISE EXCEPTION USING ERRCODE='40001',MESSAGE='LOCK_PLAN_CHANGED'; END IF;
 UPDATE @g@.context SET phase='READY' WHERE xid=c.xid;
END $fn$;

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
    AND ((OLD.status='PENDING' AND NEW.status='PROCESSING') OR (OLD.status='PROCESSING' AND NEW.status='COMPLETED'))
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

CREATE OR REPLACE FUNCTION @a@.seal_write_v1(receipt_id uuid) RETURNS void LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE c @g@.context; r @a@."MutationReceipt";
BEGIN
 IF pg_catalog.current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION USING ERRCODE='0A000',MESSAGE='unsupported transaction isolation'; END IF;
 SELECT * INTO c FROM @g@.context WHERE xid=pg_catalog.pg_current_xact_id() AND backend=pg_catalog.pg_backend_pid() AND login=session_user AND phase='READY';
 IF NOT FOUND OR c.fresh_receipt IS DISTINCT FROM receipt_id OR receipt_id IS DISTINCT FROM c.proposed_receipt OR c.effects=0 THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='fresh receipt required'; END IF;
 SELECT * INTO STRICT r FROM @a@."MutationReceipt" WHERE id=receipt_id;
 IF c.recipe='LISTING' THEN
  IF r.resource_kind<>'Listing' OR r.outcome<>'ACCEPTED' OR NOT EXISTS(SELECT 1 FROM @g@.effect_row WHERE xid=c.xid AND relation_name='Listing' AND id=r.resource_id)
   OR NOT EXISTS(SELECT 1 FROM @a@."Listing" WHERE id=r.resource_id AND seller_id=c.owner_id AND variant_id=c.variant AND version=r.result_version)
   OR NOT EXISTS(SELECT 1 FROM @a@."StockVersion" WHERE user_id=c.owner_id AND variant_id=c.variant AND version=c.initial_stock_version+1) THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='mutation truth mismatch'; END IF;
 ELSIF c.recipe='ADJUSTMENT' THEN
  IF r.resource_kind<>'StockAdjustment' OR r.resource_id<>c.proposed_receipt OR r.result_version<>1 OR r.outcome<>'ACCEPTED'
   OR NOT EXISTS(SELECT 1 FROM @g@.effect_row WHERE xid=c.xid AND relation_name='StockAdjustment' AND id=r.resource_id)
   OR NOT EXISTS(SELECT 1 FROM @a@."StockAdjustment" WHERE id=r.resource_id AND user_id=c.owner_id AND actor_id=c.actor AND created_receipt_id=receipt_id)
   OR NOT EXISTS(SELECT 1 FROM @a@."Outbox" WHERE id=c.proposed_receipt) THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='mutation truth mismatch'; END IF;
 ELSIF c.recipe='OUTBOX' THEN
  IF r.resource_kind<>'Outbox' OR r.resource_id<>c.proposed_receipt OR r.result_version<>1 OR r.outcome<>'ACCEPTED' OR NOT EXISTS(SELECT 1 FROM @a@."Outbox" WHERE id=c.proposed_receipt) THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='mutation truth mismatch'; END IF;
 ELSIF c.recipe='COMPLETE' THEN
  IF r.resource_kind<>'Reservation' OR r.resource_id<>c.target OR r.outcome<>'COMPLETED'
   OR NOT EXISTS(SELECT 1 FROM @a@."Reservation" WHERE id=c.target AND status='COMPLETED' AND version=r.result_version)
   OR NOT EXISTS(SELECT 1 FROM @g@.effect_row WHERE xid=c.xid AND relation_name='Transfer' AND id=c.proposed_receipt)
   OR NOT EXISTS(SELECT 1 FROM @a@."Transfer" WHERE id=c.proposed_receipt AND reservation_id=c.target AND created_receipt_id=receipt_id)
   OR NOT EXISTS(SELECT 1 FROM @a@."Lot" WHERE source_tx_id=c.proposed_receipt AND user_id=c.buyer)
   OR NOT EXISTS(SELECT 1 FROM @a@."LedgerEntry" WHERE transfer_id=c.proposed_receipt AND reservation_id=c.target)
   OR NOT EXISTS(SELECT 1 FROM @a@."SaleAllocation" WHERE transfer_id=c.proposed_receipt)
   OR NOT EXISTS(SELECT 1 FROM @a@."Outbox" WHERE id=c.proposed_receipt)
   OR EXISTS(SELECT 1 FROM @a@."ReservationAllocation" p JOIN @g@.member_row m ON m.xid=c.xid AND m.relation_name='Lot' AND m.id=p.lot_id
    JOIN @a@."Lot" l ON l.id=p.lot_id WHERE p.reservation_id=c.target AND p.revision_id=c.revision_id
    AND (l.quantity<>m.initial_quantity-p.quantity OR l.version<>m.initial_version+1))
   OR EXISTS(SELECT 1 FROM @g@.member_stock m WHERE m.xid=c.xid AND NOT EXISTS(SELECT 1 FROM @a@."StockVersion" s WHERE s.user_id=m.owner_id AND s.variant_id=m.variant AND s.version=m.initial_version+1)) THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='mutation truth mismatch'; END IF;
 ELSE RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='unknown mutation recipe'; END IF;
 UPDATE @g@.context SET phase='SEALED' WHERE xid=c.xid;
 SET CONSTRAINTS ALL IMMEDIATE;
END $fn$;
REVOKE EXECUTE ON FUNCTION @a@.enter_complete_v1(text,uuid,uuid,uuid,uuid,uuid,uuid,text,text,uuid) FROM PUBLIC;
$ddl$,'@a@',a),'@g@',g);
FOREACH t IN ARRAY ARRAY['Reservation','Lot','Transfer','SaleAllocation','LedgerEntry'] LOOP
 EXECUTE pg_catalog.format('CREATE TRIGGER guard_effect AFTER INSERT OR UPDATE OR DELETE ON %s.%I FOR EACH ROW EXECUTE FUNCTION %s.effect_v1()',a,t,g);
END LOOP;
END $install$;
COMMIT;
