-- B4 deals engine: seller quantity adjustment, either-party cancel and
-- audited financial correction. Appends three fixed recipes on the existing
-- frozen admission gate. No production command registration or runtime grants.
BEGIN;
DO $install$
DECLARE a text:=pg_catalog.quote_ident(current_schema()); g text:=pg_catalog.quote_ident(current_schema()||'_guard'); j text:=pg_catalog.quote_ident(current_schema()||'_jobs'); base text; extra text;
BEGIN
EXECUTE pg_catalog.replace(pg_catalog.replace(pg_catalog.replace($ddl$
ALTER TABLE @g@.command DROP CONSTRAINT command_recipe_check;
ALTER TABLE @g@.command ADD CHECK(recipe IN ('LISTING','ADJUSTMENT','OUTBOX','COMPLETE','AUTH_REGISTER','SUBJECT_INIT','SUBJECT_EFFECT','DEAL','COST_RECONCILE','DISABLE_CLEANUP','INVENTORY','ADJUST','CANCEL','FINANCIAL_CORRECTION'));
INSERT INTO @g@.permission VALUES
 ('ADJUST','Reservation','UPDATE'),('ADJUST','ReservationRevision','INSERT'),('ADJUST','ReservationAllocation','INSERT'),('ADJUST','StockVersion','UPDATE'),('ADJUST','MutationReceipt','INSERT'),('ADJUST','Outbox','INSERT'),
 ('CANCEL','Reservation','UPDATE'),('CANCEL','StockVersion','UPDATE'),('CANCEL','MutationReceipt','INSERT'),('CANCEL','Outbox','INSERT'),
 ('FINANCIAL_CORRECTION','FinancialCorrection','INSERT'),('FINANCIAL_CORRECTION','MutationReceipt','INSERT'),('FINANCIAL_CORRECTION','Outbox','INSERT');
CREATE TABLE @g@.planned_adjust(xid xid8 PRIMARY KEY REFERENCES @g@.context ON DELETE RESTRICT,new_revision uuid NOT NULL,prior_revision_no integer NOT NULL,new_quantity integer NOT NULL,price bigint NOT NULL,condition @a@."Condition" NOT NULL,effective_total bigint NOT NULL,recorded integer NOT NULL,defaulted integer NOT NULL);
CREATE TABLE @g@.adjust_member(xid xid8 REFERENCES @g@.context ON DELETE RESTRICT,allocation_id uuid NOT NULL,lot_id uuid NOT NULL,ordinal integer NOT NULL,quantity integer NOT NULL,source_cents bigint,provenance @a@."CostProvenance" NOT NULL,effective bigint NOT NULL,defaulted boolean NOT NULL,lot_cost_version integer NOT NULL,lot_version integer NOT NULL,PRIMARY KEY(xid,allocation_id));

-- Either-party cancel: derive both parties from the target reservation, lock the
-- complete sorted User set, then seller stock only. Disabled party rejected.
CREATE FUNCTION @a@.enter_cancel_v1(cmd text, actor_id uuid, session_id uuid, reservation_id uuid, expected_seller uuid, expected_buyer uuid, expected_variant uuid, delivery_key text, request_hash text, receipt_id uuid) RETURNS uuid LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
#variable_conflict use_variable
DECLARE seller uuid; buyer_id uuid; variant_id uuid; listing_id uuid; v_revision uuid; uid uuid; disabled timestamptz; pid uuid;
BEGIN
 IF pg_catalog.current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION USING ERRCODE='0A000',MESSAGE='unsupported transaction isolation'; END IF;
 IF EXISTS(SELECT 1 FROM @g@.context WHERE xid=pg_catalog.pg_current_xact_id()) OR EXISTS(SELECT 1 FROM @j@.context WHERE xid=pg_catalog.pg_current_xact_id()) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='mutation reentry denied'; END IF;
 IF NOT EXISTS(SELECT 1 FROM @g@.command WHERE login=session_user AND command=cmd AND recipe='CANCEL' AND revision=1)
  OR actor_id IS NULL OR reservation_id IS NULL OR receipt_id IS NULL OR delivery_key IS NULL OR octet_length(delivery_key) NOT BETWEEN 1 AND 128 OR request_hash IS NULL OR request_hash !~ '^[0-9a-f]{64}$' THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='mutation command denied'; END IF;
 SELECT seller_id,r.buyer_id,r.variant_id,r.listing_id,current_revision_id INTO seller,buyer_id,variant_id,listing_id,v_revision FROM @a@."Reservation" r WHERE id=reservation_id;
 IF NOT FOUND OR seller=buyer_id OR seller IS DISTINCT FROM expected_seller OR buyer_id IS DISTINCT FROM expected_buyer OR variant_id IS DISTINCT FROM expected_variant OR actor_id NOT IN (seller,buyer_id) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='mutation scope denied'; END IF;
 FOR uid IN SELECT id FROM @a@."User" WHERE id IN (seller,buyer_id) ORDER BY id FOR UPDATE LOOP
  SELECT disabled_at INTO disabled FROM @a@."User" WHERE id=uid;
  IF disabled IS NOT NULL THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='FORBIDDEN'; END IF;
 END LOOP;
 IF NOT EXISTS(SELECT 1 FROM @a@."User" WHERE id=seller) OR NOT EXISTS(SELECT 1 FROM @a@."User" WHERE id=buyer_id)
  OR NOT EXISTS(SELECT 1 FROM @a@."Session" WHERE id=session_id AND user_id=actor_id AND revoked_at IS NULL AND expires_at>pg_catalog.clock_timestamp()) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='FORBIDDEN'; END IF;
 IF NOT EXISTS(SELECT 1 FROM @a@."Reservation" r WHERE id=reservation_id AND seller_id=seller AND r.buyer_id=buyer_id AND r.variant_id=variant_id AND r.listing_id=listing_id AND current_revision_id=v_revision) THEN RAISE EXCEPTION USING ERRCODE='40001',MESSAGE='LOCK_PLAN_CHANGED'; END IF;
 SELECT id INTO pid FROM @a@."MutationPrincipal" WHERE user_id=actor_id AND kind='USER';
 IF pid IS NULL THEN pid:=pg_catalog.gen_random_uuid(); END IF;
 SET CONSTRAINTS @g@.guard_lifecycle DEFERRED;
 INSERT INTO @g@.context(xid,backend,login,command,recipe,phase,actor,owner_id,variant,principal,client_key,payload_hash,proposed_receipt,target,buyer,listing,revision_id)
 VALUES(pg_catalog.pg_current_xact_id(),pg_catalog.pg_backend_pid(),session_user,cmd,'CANCEL','AUTH_LOCKED',actor_id,seller,variant_id,pid,delivery_key,request_hash,receipt_id,reservation_id,buyer_id,listing_id,v_revision);
 INSERT INTO @g@.member_user SELECT pg_catalog.pg_current_xact_id(),id FROM @a@."User" WHERE id IN (seller,buyer_id);
 IF NOT EXISTS(SELECT 1 FROM @a@."MutationPrincipal" WHERE id=pid) THEN
  INSERT INTO @g@.ticket VALUES(pg_catalog.pg_current_xact_id(),'MutationPrincipal','INSERT',pg_catalog.jsonb_build_object('id',pid,'kind','USER','user_id',actor_id,'service_name',NULL));
  INSERT INTO @a@."MutationPrincipal"(id,kind,user_id) VALUES(pid,'USER',actor_id);
  DELETE FROM @g@.ticket WHERE xid=pg_catalog.pg_current_xact_id();
 END IF;
 PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(pid::text||':'||cmd||':'||delivery_key,1));
 RETURN pid;
END $fn$;

-- Seller-only quantity adjustment; both parties locked, seller stock only.
CREATE FUNCTION @a@.enter_adjust_v1(cmd text, actor_id uuid, session_id uuid, reservation_id uuid, expected_seller uuid, expected_buyer uuid, expected_variant uuid, delivery_key text, request_hash text, receipt_id uuid) RETURNS uuid LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
#variable_conflict use_variable
DECLARE seller uuid; buyer_id uuid; variant_id uuid; listing_id uuid; v_revision uuid; uid uuid; disabled timestamptz; pid uuid;
BEGIN
 IF pg_catalog.current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION USING ERRCODE='0A000',MESSAGE='unsupported transaction isolation'; END IF;
 IF EXISTS(SELECT 1 FROM @g@.context WHERE xid=pg_catalog.pg_current_xact_id()) OR EXISTS(SELECT 1 FROM @j@.context WHERE xid=pg_catalog.pg_current_xact_id()) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='mutation reentry denied'; END IF;
 IF NOT EXISTS(SELECT 1 FROM @g@.command WHERE login=session_user AND command=cmd AND recipe='ADJUST' AND revision=1)
  OR actor_id IS NULL OR reservation_id IS NULL OR receipt_id IS NULL OR delivery_key IS NULL OR octet_length(delivery_key) NOT BETWEEN 1 AND 128 OR request_hash IS NULL OR request_hash !~ '^[0-9a-f]{64}$' THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='mutation command denied'; END IF;
 SELECT seller_id,r.buyer_id,r.variant_id,r.listing_id,current_revision_id INTO seller,buyer_id,variant_id,listing_id,v_revision FROM @a@."Reservation" r WHERE id=reservation_id;
 IF NOT FOUND OR seller=buyer_id OR seller IS DISTINCT FROM expected_seller OR buyer_id IS DISTINCT FROM expected_buyer OR variant_id IS DISTINCT FROM expected_variant OR actor_id<>seller THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='mutation scope denied'; END IF;
 FOR uid IN SELECT id FROM @a@."User" WHERE id IN (seller,buyer_id) ORDER BY id FOR UPDATE LOOP
  SELECT disabled_at INTO disabled FROM @a@."User" WHERE id=uid;
  IF disabled IS NOT NULL THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='FORBIDDEN'; END IF;
 END LOOP;
 IF NOT EXISTS(SELECT 1 FROM @a@."User" WHERE id=seller) OR NOT EXISTS(SELECT 1 FROM @a@."User" WHERE id=buyer_id)
  OR NOT EXISTS(SELECT 1 FROM @a@."Session" WHERE id=session_id AND user_id=actor_id AND revoked_at IS NULL AND expires_at>pg_catalog.clock_timestamp()) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='FORBIDDEN'; END IF;
 IF NOT EXISTS(SELECT 1 FROM @a@."Reservation" r WHERE id=reservation_id AND seller_id=seller AND r.buyer_id=buyer_id AND r.variant_id=variant_id AND r.listing_id=listing_id AND current_revision_id=v_revision) THEN RAISE EXCEPTION USING ERRCODE='40001',MESSAGE='LOCK_PLAN_CHANGED'; END IF;
 SELECT id INTO pid FROM @a@."MutationPrincipal" WHERE user_id=actor_id AND kind='USER';
 IF pid IS NULL THEN pid:=pg_catalog.gen_random_uuid(); END IF;
 SET CONSTRAINTS @g@.guard_lifecycle DEFERRED;
 INSERT INTO @g@.context(xid,backend,login,command,recipe,phase,actor,owner_id,variant,principal,client_key,payload_hash,proposed_receipt,target,buyer,listing,revision_id)
 VALUES(pg_catalog.pg_current_xact_id(),pg_catalog.pg_backend_pid(),session_user,cmd,'ADJUST','AUTH_LOCKED',actor_id,seller,variant_id,pid,delivery_key,request_hash,receipt_id,reservation_id,buyer_id,listing_id,v_revision);
 INSERT INTO @g@.member_user SELECT pg_catalog.pg_current_xact_id(),id FROM @a@."User" WHERE id IN (seller,buyer_id);
 IF NOT EXISTS(SELECT 1 FROM @a@."MutationPrincipal" WHERE id=pid) THEN
  INSERT INTO @g@.ticket VALUES(pg_catalog.pg_current_xact_id(),'MutationPrincipal','INSERT',pg_catalog.jsonb_build_object('id',pid,'kind','USER','user_id',actor_id,'service_name',NULL));
  INSERT INTO @a@."MutationPrincipal"(id,kind,user_id) VALUES(pid,'USER',actor_id);
  DELETE FROM @g@.ticket WHERE xid=pg_catalog.pg_current_xact_id();
 END IF;
 PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(pid::text||':'||cmd||':'||delivery_key,1));
 RETURN pid;
END $fn$;

-- Seller-only financial correction of own completed ledger evidence. No stock.
CREATE FUNCTION @a@.enter_financial_v1(cmd text, actor_id uuid, session_id uuid, ledger_entry_id uuid, expected_seller uuid, expected_variant uuid, delivery_key text, request_hash text, receipt_id uuid) RETURNS uuid LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
#variable_conflict use_variable
DECLARE seller uuid; variant_id uuid; pid uuid; disabled timestamptz;
BEGIN
 IF pg_catalog.current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION USING ERRCODE='0A000',MESSAGE='unsupported transaction isolation'; END IF;
 IF EXISTS(SELECT 1 FROM @g@.context WHERE xid=pg_catalog.pg_current_xact_id()) OR EXISTS(SELECT 1 FROM @j@.context WHERE xid=pg_catalog.pg_current_xact_id()) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='mutation reentry denied'; END IF;
 IF NOT EXISTS(SELECT 1 FROM @g@.command WHERE login=session_user AND command=cmd AND recipe='FINANCIAL_CORRECTION' AND revision=1)
  OR actor_id IS NULL OR ledger_entry_id IS NULL OR receipt_id IS NULL OR delivery_key IS NULL OR octet_length(delivery_key) NOT BETWEEN 1 AND 128 OR request_hash IS NULL OR request_hash !~ '^[0-9a-f]{64}$' THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='mutation command denied'; END IF;
 SELECT e.user_id,e.variant_id INTO seller,variant_id FROM @a@."LedgerEntry" e WHERE e.id=ledger_entry_id;
 IF NOT FOUND OR seller<>actor_id OR seller IS DISTINCT FROM expected_seller OR variant_id IS DISTINCT FROM expected_variant THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='mutation scope denied'; END IF;
 SELECT disabled_at INTO disabled FROM @a@."User" WHERE id=seller FOR UPDATE;
 IF NOT FOUND OR disabled IS NOT NULL OR NOT EXISTS(SELECT 1 FROM @a@."Session" WHERE id=session_id AND user_id=actor_id AND revoked_at IS NULL AND expires_at>pg_catalog.clock_timestamp()) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='FORBIDDEN'; END IF;
 IF NOT EXISTS(SELECT 1 FROM @a@."LedgerEntry" e WHERE e.id=ledger_entry_id AND e.user_id=seller AND e.variant_id=expected_variant) THEN RAISE EXCEPTION USING ERRCODE='40001',MESSAGE='LOCK_PLAN_CHANGED'; END IF;
 SELECT id INTO pid FROM @a@."MutationPrincipal" WHERE user_id=actor_id AND kind='USER';
 IF pid IS NULL THEN pid:=pg_catalog.gen_random_uuid(); END IF;
 SET CONSTRAINTS @g@.guard_lifecycle DEFERRED;
 INSERT INTO @g@.context(xid,backend,login,command,recipe,phase,actor,owner_id,variant,principal,client_key,payload_hash,proposed_receipt,target)
 VALUES(pg_catalog.pg_current_xact_id(),pg_catalog.pg_backend_pid(),session_user,cmd,'FINANCIAL_CORRECTION','AUTH_LOCKED',actor_id,seller,variant_id,pid,delivery_key,request_hash,receipt_id,ledger_entry_id);
 INSERT INTO @g@.member_user VALUES(pg_catalog.pg_current_xact_id(),seller);
 IF NOT EXISTS(SELECT 1 FROM @a@."MutationPrincipal" WHERE id=pid) THEN
  INSERT INTO @g@.ticket VALUES(pg_catalog.pg_current_xact_id(),'MutationPrincipal','INSERT',pg_catalog.jsonb_build_object('id',pid,'kind','USER','user_id',actor_id,'service_name',NULL));
  INSERT INTO @a@."MutationPrincipal"(id,kind,user_id) VALUES(pid,'USER',actor_id);
  DELETE FROM @g@.ticket WHERE xid=pg_catalog.pg_current_xact_id();
 END IF;
 PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(pid::text||':'||cmd||':'||delivery_key,1));
 RETURN pid;
END $fn$;

-- Wrapper on prepare: recheck reservation drift for ADJUST/CANCEL after the
-- complete User/stock/row locks; FINANCIAL_CORRECTION keeps no stock changes.
ALTER FUNCTION @a@.prepare_write_v1() RENAME TO prepare_deal_domain_v2;
CREATE FUNCTION @a@.prepare_write_v1() RETURNS void LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE c @g@.context;
BEGIN
 IF pg_catalog.current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION USING ERRCODE='0A000',MESSAGE='unsupported transaction isolation'; END IF;
 SELECT * INTO c FROM @g@.context WHERE xid=pg_catalog.pg_current_xact_id() AND backend=pg_catalog.pg_backend_pid() AND login=session_user AND phase='AUTH_LOCKED';
 IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='mutation phase denied'; END IF;
 PERFORM @a@.prepare_deal_domain_v2();
 IF c.recipe IN ('ADJUST','CANCEL') AND NOT EXISTS(SELECT 1 FROM @a@."Reservation" r WHERE r.id=c.target AND r.seller_id=c.owner_id AND r.buyer_id=c.buyer AND r.variant_id=c.variant AND r.listing_id=c.listing AND r.current_revision_id=c.revision_id AND r.status='PENDING') THEN RAISE EXCEPTION USING ERRCODE='40001',MESSAGE='LOCK_PLAN_CHANGED'; END IF;
END $fn$;

-- ADJUST planning: compute the authoritative successor revision + full snapshot
-- from the locked current rows. Never accepts a caller-computed allocation.
CREATE FUNCTION @a@.plan_adjust_v1(body jsonb) RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE
 c @g@.context; v_alloc @a@."ReservationAllocation"; v_lot @a@."Lot";
 v_res_version integer; v_res_quantity integer; v_res_condition @a@."Condition"; v_res_price bigint; v_cur_rev uuid; v_rev_no integer;
 v_new_rev uuid; v_new_qty integer; v_remain integer; v_take integer; v_ord integer:=1; v_total bigint:=0; v_recorded integer:=0; v_defaulted integer:=0; v_pinned integer;
BEGIN
 IF pg_catalog.current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION USING ERRCODE='0A000',MESSAGE='unsupported transaction isolation'; END IF;
 SELECT * INTO c FROM @g@.context WHERE xid=pg_catalog.pg_current_xact_id() AND backend=pg_catalog.pg_backend_pid() AND login=session_user AND recipe='ADJUST' AND phase='READY';
 IF NOT FOUND OR EXISTS(SELECT 1 FROM @g@.planned_adjust WHERE xid=c.xid) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='adjust phase denied'; END IF;
 IF pg_catalog.jsonb_typeof(body)<>'object' OR body->>'operation'<>'ADJUST' OR body->>'reservation_id'<>c.target::text THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='VALIDATION'; END IF;
 IF body->>'new_quantity' !~ '^[1-9][0-9]*$' OR (body->>'stock_version')::integer IS DISTINCT FROM c.initial_stock_version THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='VALIDATION'; END IF;
 SELECT version,quantity,condition,agreed_unit_price_cents,current_revision_id INTO v_res_version,v_res_quantity,v_res_condition,v_res_price,v_cur_rev FROM @a@."Reservation" WHERE id=c.target;
 IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='40001',MESSAGE='LOCK_PLAN_CHANGED'; END IF;
 IF (body->>'reservation_version')::integer IS DISTINCT FROM v_res_version THEN RAISE EXCEPTION USING ERRCODE='40001',MESSAGE='PREVIEW_STALE'; END IF;
 v_new_qty:=(body->>'new_quantity')::integer;
 IF v_new_qty<1 OR v_new_qty>1000000 OR v_new_qty=v_res_quantity THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='VALIDATION'; END IF;
 SELECT revision_no INTO STRICT v_rev_no FROM @a@."ReservationRevision" WHERE id=v_cur_rev;
 v_new_rev:=pg_catalog.md5(c.proposed_receipt::text||c.target::text)::uuid;
 v_remain:=v_new_qty;
 IF v_new_qty<v_res_quantity THEN
  FOR v_alloc IN SELECT * FROM @a@."ReservationAllocation" WHERE reservation_id=c.target AND revision_id=v_cur_rev ORDER BY ordinal LOOP
   v_take:=least(v_remain,v_alloc.quantity);
   IF v_take<=0 THEN EXIT; END IF;
   INSERT INTO @g@.adjust_member VALUES(c.xid,pg_catalog.md5(c.proposed_receipt::text||v_alloc.id::text)::uuid,v_alloc.lot_id,v_ord,v_take,v_alloc.source_unit_cost_cents,v_alloc.cost_provenance,v_alloc.effective_unit_cost_cents,v_alloc.defaulted,v_alloc.lot_cost_version,v_alloc.lot_version_at_accept);
   v_total:=v_total+v_take::bigint*v_alloc.effective_unit_cost_cents;
   IF v_alloc.defaulted THEN v_defaulted:=v_defaulted+v_take; ELSE v_recorded:=v_recorded+v_take; END IF;
   v_ord:=v_ord+1; v_remain:=v_remain-v_take;
  END LOOP;
 ELSE
  FOR v_alloc IN SELECT * FROM @a@."ReservationAllocation" WHERE reservation_id=c.target AND revision_id=v_cur_rev ORDER BY ordinal LOOP
   INSERT INTO @g@.adjust_member VALUES(c.xid,pg_catalog.md5(c.proposed_receipt::text||v_alloc.id::text)::uuid,v_alloc.lot_id,v_ord,v_alloc.quantity,v_alloc.source_unit_cost_cents,v_alloc.cost_provenance,v_alloc.effective_unit_cost_cents,v_alloc.defaulted,v_alloc.lot_cost_version,v_alloc.lot_version_at_accept);
   v_total:=v_total+v_alloc.quantity::bigint*v_alloc.effective_unit_cost_cents;
   IF v_alloc.defaulted THEN v_defaulted:=v_defaulted+v_alloc.quantity; ELSE v_recorded:=v_recorded+v_alloc.quantity; END IF;
   v_ord:=v_ord+1; v_remain:=v_remain-v_alloc.quantity;
  END LOOP;
  FOR v_lot IN SELECT * FROM @a@."Lot" WHERE user_id=c.owner_id AND variant_id=c.variant AND condition=v_res_condition AND quantity>0 ORDER BY acquired_at,fifo_tie_id,id LOOP
   SELECT coalesce(sum(p.quantity),0)::integer INTO v_pinned FROM @a@."ReservationAllocation" p JOIN @a@."Reservation" rr ON rr.id=p.reservation_id AND rr.current_revision_id=p.revision_id WHERE p.lot_id=v_lot.id AND rr.status IN ('PENDING','PROCESSING') AND rr.id<>c.target;
   v_take:=least(v_remain,v_lot.quantity-v_pinned);
   IF v_take>0 THEN
    IF EXISTS(SELECT 1 FROM @g@.adjust_member m WHERE m.xid=c.xid AND m.lot_id=v_lot.id AND m.ordinal=(SELECT max(mm.ordinal) FROM @g@.adjust_member mm WHERE mm.xid=c.xid)) THEN
     UPDATE @g@.adjust_member SET quantity=quantity+v_take WHERE xid=c.xid AND lot_id=v_lot.id AND ordinal=(SELECT max(mm.ordinal) FROM @g@.adjust_member mm WHERE mm.xid=c.xid);
    ELSE
     INSERT INTO @g@.adjust_member VALUES(c.xid,pg_catalog.md5(c.proposed_receipt::text||v_lot.id::text||v_ord::text)::uuid,v_lot.id,v_ord,v_take,v_lot.unit_cost_cents,v_lot.cost_provenance,coalesce(v_lot.unit_cost_cents,0),v_lot.unit_cost_cents IS NULL,v_lot.cost_version,v_lot.version);
     v_ord:=v_ord+1;
    END IF;
    v_total:=v_total+v_take::bigint*coalesce(v_lot.unit_cost_cents,0);
    IF v_lot.unit_cost_cents IS NULL THEN v_defaulted:=v_defaulted+v_take; ELSE v_recorded:=v_recorded+v_take; END IF;
    v_remain:=v_remain-v_take;
   END IF;
  END LOOP;
 END IF;
 IF v_remain<>0 THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='STOCK_PROTECTED'; END IF;
 INSERT INTO @g@.planned_adjust VALUES(c.xid,v_new_rev,v_rev_no,v_new_qty,v_res_price,v_res_condition,v_total,v_recorded,v_defaulted);
 RETURN pg_catalog.jsonb_build_object('new_revision',v_new_rev,'prior_revision_no',v_rev_no,'new_quantity',v_new_qty,'price',v_res_price::text,'condition',v_res_condition,'effective_cost_total_cents',v_total::text,'recorded_quantity',v_recorded,'defaulted_quantity',v_defaulted,'allocations',coalesce((SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('allocation_id',allocation_id,'lot_id',lot_id,'ordinal',ordinal,'quantity',quantity,'source_unit_cost_cents',source_cents::text,'cost_provenance',provenance,'effective_unit_cost_cents',effective::text,'defaulted',defaulted,'lot_cost_version',lot_cost_version,'lot_version_at_accept',lot_version) ORDER BY ordinal) FROM @g@.adjust_member WHERE xid=c.xid),'[]'::jsonb));
END $fn$;

CREATE FUNCTION @g@.cancel_check_v1() RETURNS trigger LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE c @g@.context; ok boolean:=false;
BEGIN
 SELECT * INTO c FROM @g@.context WHERE xid=pg_catalog.pg_current_xact_id() AND backend=pg_catalog.pg_backend_pid() AND login=session_user AND recipe='CANCEL' AND phase='READY';
 CASE TG_TABLE_NAME
 WHEN 'Reservation' THEN
  IF TG_OP='UPDATE' THEN ok:=OLD.id=c.target AND NEW.id=c.target AND OLD.seller_id=c.owner_id AND OLD.buyer_id=c.buyer AND OLD.variant_id=c.variant AND OLD.listing_id=c.listing AND OLD.current_revision_id=c.revision_id AND OLD.status='PENDING' AND NEW.status='CANCELLED' AND NEW.cancellation_reason='CANCELLED_BY_PARTY' AND NEW.version=OLD.version+1
   AND (pg_catalog.to_jsonb(OLD)-ARRAY['status','cancellation_reason','version'])=(pg_catalog.to_jsonb(NEW)-ARRAY['status','cancellation_reason','version'])
   AND EXISTS(SELECT 1 FROM @g@.member_row WHERE xid=c.xid AND relation_name='Reservation' AND id=OLD.id AND initial_version=OLD.version); END IF;
 WHEN 'StockVersion' THEN
  IF TG_OP='UPDATE' THEN ok:=NEW.user_id=OLD.user_id AND NEW.user_id=c.owner_id AND NEW.variant_id=OLD.variant_id AND NEW.variant_id=c.variant AND NEW.version=OLD.version+1 AND EXISTS(SELECT 1 FROM @g@.member_stock WHERE xid=c.xid AND owner_id=c.owner_id AND variant=c.variant AND initial_version=OLD.version); END IF;
 WHEN 'MutationReceipt' THEN
  IF TG_OP='INSERT' THEN ok:=c.fresh_receipt IS NULL AND NEW.id=c.proposed_receipt AND NEW.principal_id=c.principal AND NEW.command=c.command AND NEW.client_key=c.client_key AND NEW.payload_hash=c.payload_hash; END IF;
 WHEN 'Outbox' THEN
  IF TG_OP='INSERT' THEN ok:=NEW.id=c.proposed_receipt AND NEW.effect_id=c.target AND NEW.event_type='Cancelled' AND NEW.effect_type='Reservation' AND NEW.payload='{}'::jsonb AND NEW.event_ordinal=0 AND NEW.status='PENDING' AND NEW.attempts=0; END IF;
 ELSE ok:=false;
 END CASE;
 IF NOT coalesce(ok,false) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='cancel scope denied'; END IF;
 RETURN NEW;
END $fn$;

CREATE FUNCTION @g@.adjust_check_v1() RETURNS trigger LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE c @g@.context; p @g@.planned_adjust; ok boolean:=false;
BEGIN
 SELECT * INTO c FROM @g@.context WHERE xid=pg_catalog.pg_current_xact_id() AND backend=pg_catalog.pg_backend_pid() AND login=session_user AND recipe='ADJUST' AND phase='READY';
 SELECT * INTO p FROM @g@.planned_adjust WHERE xid=c.xid;
 CASE TG_TABLE_NAME
 WHEN 'ReservationRevision' THEN
  IF TG_OP='INSERT' THEN ok:=NEW.id=p.new_revision AND NEW.reservation_id=c.target AND NEW.revision_no=p.prior_revision_no+1 AND NEW.prior_revision_id=c.revision_id AND NEW.cost_correction_id IS NULL AND NEW.actor_id=c.actor AND NEW.cause='ADJUST' AND NEW.quantity=p.new_quantity AND NEW.agreed_unit_price_cents=p.price AND NEW.effective_cost_total_cents=p.effective_total AND NEW.recorded_quantity=p.recorded AND NEW.defaulted_quantity=p.defaulted; END IF;
 WHEN 'ReservationAllocation' THEN
  IF TG_OP='INSERT' THEN ok:=NEW.reservation_id=c.target AND NEW.revision_id=p.new_revision AND NEW.seller_id=c.owner_id AND NEW.variant_id=c.variant AND NEW.condition=p.condition AND EXISTS(SELECT 1 FROM @g@.adjust_member m WHERE m.xid=c.xid AND m.allocation_id=NEW.id AND m.lot_id=NEW.lot_id AND m.ordinal=NEW.ordinal AND m.quantity=NEW.quantity AND m.source_cents IS NOT DISTINCT FROM NEW.source_unit_cost_cents AND m.provenance=NEW.cost_provenance AND m.effective=NEW.effective_unit_cost_cents AND m.defaulted=NEW.defaulted AND m.lot_cost_version=NEW.lot_cost_version AND m.lot_version=NEW.lot_version_at_accept); END IF;
 WHEN 'Reservation' THEN
  IF TG_OP='UPDATE' THEN ok:=OLD.id=c.target AND NEW.id=c.target AND OLD.seller_id=c.owner_id AND OLD.buyer_id=c.buyer AND OLD.variant_id=c.variant AND OLD.listing_id=c.listing AND OLD.status='PENDING' AND NEW.status='PENDING' AND OLD.current_revision_id=c.revision_id AND NEW.current_revision_id=p.new_revision AND NEW.quantity=p.new_quantity AND NEW.version=OLD.version+1
   AND (pg_catalog.to_jsonb(OLD)-ARRAY['quantity','current_revision_id','version'])=(pg_catalog.to_jsonb(NEW)-ARRAY['quantity','current_revision_id','version'])
   AND EXISTS(SELECT 1 FROM @g@.member_row WHERE xid=c.xid AND relation_name='Reservation' AND id=OLD.id AND initial_version=OLD.version); END IF;
 WHEN 'StockVersion' THEN
  IF TG_OP='UPDATE' THEN ok:=NEW.user_id=OLD.user_id AND NEW.user_id=c.owner_id AND NEW.variant_id=OLD.variant_id AND NEW.variant_id=c.variant AND NEW.version=OLD.version+1 AND EXISTS(SELECT 1 FROM @g@.member_stock WHERE xid=c.xid AND owner_id=c.owner_id AND variant=c.variant AND initial_version=OLD.version); END IF;
 WHEN 'MutationReceipt' THEN
  IF TG_OP='INSERT' THEN ok:=c.fresh_receipt IS NULL AND NEW.id=c.proposed_receipt AND NEW.principal_id=c.principal AND NEW.command=c.command AND NEW.client_key=c.client_key AND NEW.payload_hash=c.payload_hash; END IF;
 WHEN 'Outbox' THEN
  IF TG_OP='INSERT' THEN ok:=NEW.id=c.proposed_receipt AND NEW.effect_id=c.target AND NEW.event_type='Adjusted' AND NEW.effect_type='Reservation' AND NEW.payload='{}'::jsonb AND NEW.event_ordinal=0 AND NEW.status='PENDING' AND NEW.attempts=0; END IF;
 ELSE ok:=false;
 END CASE;
 IF NOT coalesce(ok,false) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='adjust scope denied'; END IF;
 RETURN NEW;
END $fn$;

CREATE FUNCTION @g@.financial_check_v1() RETURNS trigger LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE c @g@.context; ok boolean:=false;
BEGIN
 SELECT * INTO c FROM @g@.context WHERE xid=pg_catalog.pg_current_xact_id() AND backend=pg_catalog.pg_backend_pid() AND login=session_user AND recipe='FINANCIAL_CORRECTION' AND phase='READY';
 CASE TG_TABLE_NAME
 WHEN 'FinancialCorrection' THEN
  IF TG_OP='INSERT' THEN ok:=NEW.id=c.proposed_receipt AND NEW.created_receipt_id=c.proposed_receipt AND NEW.ledger_entry_id=c.target AND NEW.actor_id=c.actor AND NEW.reason IS NOT NULL AND length(pg_catalog.btrim(NEW.reason))>0 AND NEW.before IS NOT NULL AND NEW.after IS NOT NULL; END IF;
 WHEN 'MutationReceipt' THEN
  IF TG_OP='INSERT' THEN ok:=c.fresh_receipt IS NULL AND NEW.id=c.proposed_receipt AND NEW.principal_id=c.principal AND NEW.command=c.command AND NEW.client_key=c.client_key AND NEW.payload_hash=c.payload_hash; END IF;
 WHEN 'Outbox' THEN
  IF TG_OP='INSERT' THEN ok:=NEW.id=c.proposed_receipt AND NEW.effect_id=c.proposed_receipt AND NEW.event_type='FinancialCorrected' AND NEW.effect_type='FinancialCorrection' AND NEW.payload='{}'::jsonb AND NEW.event_ordinal=0 AND NEW.status='PENDING' AND NEW.attempts=0; END IF;
 ELSE ok:=false;
 END CASE;
 IF NOT coalesce(ok,false) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='financial scope denied'; END IF;
 RETURN NEW;
END $fn$;

CREATE FUNCTION @a@.seal_cancel_v1(receipt_id uuid) RETURNS void LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE c @g@.context;
BEGIN
 SELECT * INTO c FROM @g@.context WHERE xid=pg_catalog.pg_current_xact_id() AND backend=pg_catalog.pg_backend_pid() AND login=session_user AND phase='READY' AND recipe='CANCEL';
 IF NOT FOUND OR c.fresh_receipt IS DISTINCT FROM receipt_id OR c.proposed_receipt IS DISTINCT FROM receipt_id THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='fresh cancel receipt required'; END IF;
 IF NOT EXISTS(SELECT 1 FROM @a@."MutationReceipt" m JOIN @a@."Reservation" r ON r.id=m.resource_id WHERE m.id=receipt_id AND m.resource_kind='Reservation' AND m.resource_id=c.target AND m.outcome='CANCELLED' AND m.result_version=r.version AND r.status='CANCELLED')
  OR NOT EXISTS(SELECT 1 FROM @a@."StockVersion" WHERE user_id=c.owner_id AND variant_id=c.variant AND version=c.initial_stock_version+1)
  OR NOT EXISTS(SELECT 1 FROM @a@."Outbox" WHERE id=receipt_id)
  OR EXISTS(SELECT 1 FROM @a@."Transfer" WHERE reservation_id=c.target) THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='cancel truth mismatch'; END IF;
 UPDATE @g@.context SET phase='SEALED' WHERE xid=c.xid;
 SET CONSTRAINTS ALL IMMEDIATE;
END $fn$;

CREATE FUNCTION @a@.seal_adjust_v1(receipt_id uuid) RETURNS void LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE c @g@.context; p @g@.planned_adjust;
BEGIN
 SELECT * INTO c FROM @g@.context WHERE xid=pg_catalog.pg_current_xact_id() AND backend=pg_catalog.pg_backend_pid() AND login=session_user AND phase='READY' AND recipe='ADJUST';
 IF NOT FOUND OR c.fresh_receipt IS DISTINCT FROM receipt_id OR c.proposed_receipt IS DISTINCT FROM receipt_id THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='fresh adjust receipt required'; END IF;
 SELECT * INTO STRICT p FROM @g@.planned_adjust WHERE xid=c.xid;
 IF NOT EXISTS(SELECT 1 FROM @a@."MutationReceipt" WHERE id=receipt_id AND resource_kind='Reservation' AND resource_id=c.target AND result_version=(SELECT version FROM @a@."Reservation" WHERE id=c.target) AND outcome='ACCEPTED')
  OR NOT EXISTS(SELECT 1 FROM @a@."Reservation" WHERE id=c.target AND status='PENDING' AND quantity=p.new_quantity AND current_revision_id=p.new_revision)
  OR NOT EXISTS(SELECT 1 FROM @a@."ReservationRevision" WHERE id=p.new_revision AND reservation_id=c.target AND revision_no=p.prior_revision_no+1 AND prior_revision_id=c.revision_id AND quantity=p.new_quantity AND effective_cost_total_cents=p.effective_total AND recorded_quantity=p.recorded AND defaulted_quantity=p.defaulted)
  OR EXISTS(SELECT 1 FROM @g@.adjust_member m LEFT JOIN @a@."ReservationAllocation" aa ON aa.id=m.allocation_id WHERE m.xid=c.xid AND (aa.id IS NULL OR aa.reservation_id<>c.target OR aa.revision_id<>p.new_revision OR aa.lot_id<>m.lot_id OR aa.ordinal<>m.ordinal OR aa.quantity<>m.quantity OR aa.source_unit_cost_cents IS DISTINCT FROM m.source_cents OR aa.cost_provenance<>m.provenance OR aa.effective_unit_cost_cents<>m.effective OR aa.defaulted<>m.defaulted OR aa.lot_cost_version<>m.lot_cost_version OR aa.lot_version_at_accept<>m.lot_version))
  OR NOT EXISTS(SELECT 1 FROM @a@."StockVersion" WHERE user_id=c.owner_id AND variant_id=c.variant AND version=c.initial_stock_version+1)
  OR NOT EXISTS(SELECT 1 FROM @a@."Outbox" WHERE id=receipt_id) THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='adjust truth mismatch'; END IF;
 UPDATE @g@.context SET phase='SEALED' WHERE xid=c.xid;
 SET CONSTRAINTS ALL IMMEDIATE;
END $fn$;

CREATE FUNCTION @a@.seal_financial_v1(receipt_id uuid) RETURNS void LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE c @g@.context;
BEGIN
 SELECT * INTO c FROM @g@.context WHERE xid=pg_catalog.pg_current_xact_id() AND backend=pg_catalog.pg_backend_pid() AND login=session_user AND phase='READY' AND recipe='FINANCIAL_CORRECTION';
 IF NOT FOUND OR c.fresh_receipt IS DISTINCT FROM receipt_id OR c.proposed_receipt IS DISTINCT FROM receipt_id THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='fresh financial receipt required'; END IF;
 IF NOT EXISTS(SELECT 1 FROM @a@."MutationReceipt" WHERE id=receipt_id AND resource_kind='FinancialCorrection' AND resource_id=receipt_id AND result_version=1 AND outcome='ACCEPTED')
  OR NOT EXISTS(SELECT 1 FROM @a@."FinancialCorrection" WHERE id=receipt_id AND ledger_entry_id=c.target AND created_receipt_id=receipt_id)
  OR NOT EXISTS(SELECT 1 FROM @a@."Outbox" WHERE id=receipt_id) THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='financial truth mismatch'; END IF;
 UPDATE @g@.context SET phase='SEALED' WHERE xid=c.xid;
 SET CONSTRAINTS ALL IMMEDIATE;
END $fn$;
REVOKE ALL ON TABLE @g@.planned_adjust,@g@.adjust_member FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION @a@.enter_cancel_v1(text,uuid,uuid,uuid,uuid,uuid,uuid,text,text,uuid),@a@.enter_adjust_v1(text,uuid,uuid,uuid,uuid,uuid,uuid,text,text,uuid),@a@.enter_financial_v1(text,uuid,uuid,uuid,uuid,uuid,text,text,uuid),@a@.prepare_deal_domain_v2(),@a@.prepare_write_v1(),@a@.plan_adjust_v1(jsonb),@a@.seal_cancel_v1(uuid),@a@.seal_adjust_v1(uuid),@a@.seal_financial_v1(uuid),@g@.cancel_check_v1(),@g@.adjust_check_v1(),@g@.financial_check_v1() FROM PUBLIC;
$ddl$,'@a@',a),'@g@',g),'@j@',j);
-- Compose the three closed branches into the frozen immediate gate.
SELECT pg_catalog.pg_get_functiondef(p.oid) INTO STRICT base FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname=current_schema()||'_guard' AND p.proname='admit_v1' AND p.pronargs=0;
IF pg_catalog.strpos(base,' IF c.phase<>''READY''')=0 THEN RAISE EXCEPTION 'b4 admit source mismatch'; END IF;
base:=pg_catalog.replace(base,'admitted boolean:=false; expected jsonb;','admitted boolean:=false; expected jsonb; padj '||g||'.planned_adjust;');
SELECT pg_catalog.pg_get_functiondef(p.oid) INTO STRICT extra FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname=current_schema()||'_guard' AND p.proname='cancel_check_v1' AND p.pronargs=0;
extra:=pg_catalog.split_part(pg_catalog.split_part(extra,' CASE TG_TABLE_NAME',2),' RETURN NEW;',1);
base:=pg_catalog.replace(base,' IF c.phase<>''READY''',' IF c.recipe=''CANCEL'' AND c.phase=''READY'' THEN
 IF NOT EXISTS(SELECT 1 FROM '||g||'.command WHERE login=session_user AND command=c.command AND recipe=c.recipe AND revision=1) OR NOT EXISTS(SELECT 1 FROM '||g||'.permission WHERE recipe=c.recipe AND relation_name=TG_TABLE_NAME AND operation=TG_OP) THEN RAISE EXCEPTION USING ERRCODE=''42501'',MESSAGE=''cancel admission denied''; END IF;
 CASE TG_TABLE_NAME'||extra||' RETURN NEW; END IF;
 IF c.phase<>''READY''');
EXECUTE base;
EXECUTE 'DROP FUNCTION '||g||'.cancel_check_v1()';
SELECT pg_catalog.pg_get_functiondef(p.oid) INTO STRICT base FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname=current_schema()||'_guard' AND p.proname='admit_v1' AND p.pronargs=0;
SELECT pg_catalog.pg_get_functiondef(p.oid) INTO STRICT extra FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname=current_schema()||'_guard' AND p.proname='adjust_check_v1' AND p.pronargs=0;
extra:=pg_catalog.split_part(pg_catalog.split_part(extra,' CASE TG_TABLE_NAME',2),' RETURN NEW;',1);
extra:=pg_catalog.replace(extra,'p.','padj.');
base:=pg_catalog.replace(base,' IF c.phase<>''READY''',' IF c.recipe=''ADJUST'' AND c.phase=''READY'' THEN
 SELECT * INTO STRICT padj FROM '||g||'.planned_adjust WHERE xid=c.xid;
 IF NOT EXISTS(SELECT 1 FROM '||g||'.command WHERE login=session_user AND command=c.command AND recipe=c.recipe AND revision=1) OR NOT EXISTS(SELECT 1 FROM '||g||'.permission WHERE recipe=c.recipe AND relation_name=TG_TABLE_NAME AND operation=TG_OP) THEN RAISE EXCEPTION USING ERRCODE=''42501'',MESSAGE=''adjust admission denied''; END IF;
 CASE TG_TABLE_NAME'||extra||' RETURN NEW; END IF;
 IF c.phase<>''READY''');
EXECUTE base;
EXECUTE 'DROP FUNCTION '||g||'.adjust_check_v1()';
SELECT pg_catalog.pg_get_functiondef(p.oid) INTO STRICT base FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname=current_schema()||'_guard' AND p.proname='admit_v1' AND p.pronargs=0;
SELECT pg_catalog.pg_get_functiondef(p.oid) INTO STRICT extra FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname=current_schema()||'_guard' AND p.proname='financial_check_v1' AND p.pronargs=0;
extra:=pg_catalog.split_part(pg_catalog.split_part(extra,' CASE TG_TABLE_NAME',2),' RETURN NEW;',1);
base:=pg_catalog.replace(base,' IF c.phase<>''READY''',' IF c.recipe=''FINANCIAL_CORRECTION'' AND c.phase=''READY'' THEN
 IF NOT EXISTS(SELECT 1 FROM '||g||'.command WHERE login=session_user AND command=c.command AND recipe=c.recipe AND revision=1) OR NOT EXISTS(SELECT 1 FROM '||g||'.permission WHERE recipe=c.recipe AND relation_name=TG_TABLE_NAME AND operation=TG_OP) THEN RAISE EXCEPTION USING ERRCODE=''42501'',MESSAGE=''financial admission denied''; END IF;
 CASE TG_TABLE_NAME'||extra||' RETURN NEW; END IF;
 IF c.phase<>''READY''');
EXECUTE base;
EXECUTE 'DROP FUNCTION '||g||'.financial_check_v1()';
-- Dispatch the three new seals before the DEAL branch in seal_write_v1.
SELECT pg_catalog.pg_get_functiondef(p.oid) INTO STRICT base FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname=current_schema() AND p.proname='seal_write_v1' AND p.pronargs=1;
IF pg_catalog.strpos(base,' IF c.recipe=''DEAL'' THEN')=0 THEN RAISE EXCEPTION 'b4 seal source mismatch'; END IF;
base:=pg_catalog.replace(base,' IF c.recipe=''DEAL'' THEN',' IF c.recipe=''CANCEL'' THEN PERFORM '||a||'.seal_cancel_v1(receipt_id); RETURN; END IF;
 IF c.recipe=''ADJUST'' THEN PERFORM '||a||'.seal_adjust_v1(receipt_id); RETURN; END IF;
 IF c.recipe=''FINANCIAL_CORRECTION'' THEN PERFORM '||a||'.seal_financial_v1(receipt_id); RETURN; END IF;
 IF c.recipe=''DEAL'' THEN');
EXECUTE base;
END $install$;
COMMIT;
