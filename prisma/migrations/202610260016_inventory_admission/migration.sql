-- B3 owner inventory only. No command registration or runtime grants.
BEGIN;
DO $install$
DECLARE a text:=pg_catalog.quote_ident(current_schema()); g text:=pg_catalog.quote_ident(current_schema()||'_guard'); j text:=pg_catalog.quote_ident(current_schema()||'_jobs'); base text; extra text;
BEGIN
EXECUTE pg_catalog.replace(pg_catalog.replace(pg_catalog.replace($ddl$
ALTER TABLE @g@.command DROP CONSTRAINT command_recipe_check;
ALTER TABLE @g@.command ADD CHECK(recipe IN ('LISTING','ADJUSTMENT','OUTBOX','COMPLETE','AUTH_REGISTER','SUBJECT_INIT','SUBJECT_EFFECT','DEAL','COST_RECONCILE','DISABLE_CLEANUP','INVENTORY'));
CREATE TABLE @g@.inventory_plan(xid xid8 PRIMARY KEY REFERENCES @g@.context ON DELETE RESTRICT,operation text NOT NULL,stamp timestamptz NOT NULL,body jsonb NOT NULL,keep_row jsonb,audit jsonb);
CREATE TABLE @g@.inventory_lot(xid xid8 REFERENCES @g@.context ON DELETE RESTRICT,id uuid NOT NULL,before_row jsonb,after_row jsonb NOT NULL,allocation jsonb,PRIMARY KEY(xid,id));
INSERT INTO @g@.permission VALUES ('INVENTORY','Lot','INSERT'),('INVENTORY','Lot','UPDATE'),('INVENTORY','KeepOverride','INSERT'),('INVENTORY','KeepOverride','UPDATE'),('INVENTORY','CostCorrection','INSERT'),('INVENTORY','StockAdjustment','INSERT'),('INVENTORY','StockAdjustmentAllocation','INSERT'),('INVENTORY','StockVersion','UPDATE'),('INVENTORY','MutationReceipt','INSERT'),('INVENTORY','Outbox','INSERT');

-- A typed intent, never a supplied lock/scope array or arbitrary row dispatcher.
-- All physical row identities/versions/FIFO allocations are computed here after
-- prepare_write_v1 has acquired the complete, fixed owner stock domain.
CREATE FUNCTION @a@.plan_inventory_v1(body jsonb) RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE c @g@.context; op text:=body->>'operation'; stamp timestamptz:=pg_catalog.clock_timestamp(); l @a@."Lot"; before_row jsonb; after_row jsonb; audit jsonb; keep_row jsonb; owned integer; keep_count integer; budget integer; requested integer; remain integer; take integer; pinned integer; condition_budget jsonb:='{}'; cond @a@."Condition"; cents bigint; provenance @a@."CostProvenance"; allowed text[]; v_unused_record record;
BEGIN
 IF pg_catalog.current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION USING ERRCODE='0A000',MESSAGE='unsupported transaction isolation'; END IF;
 SELECT * INTO c FROM @g@.context WHERE xid=pg_catalog.pg_current_xact_id() AND backend=pg_catalog.pg_backend_pid() AND login=session_user AND recipe='INVENTORY' AND phase='READY';
 IF NOT FOUND OR EXISTS(SELECT 1 FROM @g@.inventory_plan WHERE xid=c.xid) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='inventory phase denied'; END IF;
 IF op='ADD' AND c.command='InventoryAdd.v1' THEN allowed:=ARRAY['operation','stock_version','quantity','condition','cost_cents','provenance'];
 ELSIF op='KEEP' AND c.command='InventoryKeep.v1' THEN allowed:=ARRAY['operation','stock_version','keep'];
 ELSIF op='COST' AND c.command='InventoryCost.v1' THEN allowed:=ARRAY['operation','stock_version','lot_id','lot_version','cost_version','cost_cents','provenance','reason'];
 ELSIF op IN ('REMOVE','TRIM','RECLASSIFY') AND c.command='InventoryCommit.v1' THEN allowed:=CASE op WHEN 'TRIM' THEN ARRAY['operation','stock_version'] WHEN 'REMOVE' THEN ARRAY['operation','stock_version','condition','quantity'] ELSE ARRAY['operation','stock_version','condition','quantity','to_condition'] END;
 ELSE RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='inventory operation denied'; END IF;
 IF pg_catalog.jsonb_typeof(body)<>'object' OR body-allowed<>'{}'::jsonb OR NOT body ?& allowed THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='VALIDATION'; END IF;
 IF body->>'stock_version' !~ '^(0|[1-9][0-9]*)$' OR (body->>'stock_version')::integer IS DISTINCT FROM c.initial_stock_version THEN RAISE EXCEPTION USING ERRCODE='40001',MESSAGE='PREVIEW_STALE'; END IF;
 SELECT coalesce(sum(quantity),0)::integer INTO owned FROM @a@."Lot" WHERE user_id=c.owner_id AND variant_id=c.variant;
 SELECT coalesce(k.keep,p.keep_default,CASE WHEN v.finish='NORMAL' THEN 4 ELSE 1 END) INTO keep_count FROM @a@."Variant" v JOIN @a@."Printing" pr ON pr.id=v.printing_id JOIN @a@."Card" ca ON ca.id=pr.card_id LEFT JOIN @a@."KeepOverride" k ON k.user_id=c.owner_id AND k.variant_id=v.id LEFT JOIN @a@."VariantPolicy" p ON p.user_id=c.owner_id AND p.game_code=ca.game_code WHERE v.id=c.variant;
 IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='NOT_FOUND'; END IF;
 IF op IN ('ADD','COST') THEN
  IF body->>'provenance' NOT IN ('UNKNOWN','RECORDED_ZERO','RECORDED') OR NOT (body->'cost_cents'='null'::jsonb OR (pg_catalog.jsonb_typeof(body->'cost_cents')='string' AND body->>'cost_cents' ~ '^(0|[1-9][0-9]*)$')) THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='VALIDATION'; END IF;
  cents:=(body->>'cost_cents')::bigint; provenance:=(body->>'provenance')::@a@."CostProvenance";
  IF NOT @a@.valid_cost(cents,provenance) THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='VALIDATION'; END IF;
 END IF;
 IF op IN ('ADD','REMOVE','RECLASSIFY') THEN
  IF body->>'quantity' !~ '^[1-9][0-9]*$' OR (body->>'quantity')::integer NOT BETWEEN 1 AND 1000000 OR body->>'condition' NOT IN ('NM','LP','MP','HP','DAMAGED') THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='VALIDATION'; END IF;
 END IF;
 IF op='ADD' THEN
  IF owned+(body->>'quantity')::integer>1000000 THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='QUANTITY_LIMIT'; END IF;
  after_row:=pg_catalog.jsonb_build_object('id',c.proposed_receipt,'user_id',c.owner_id,'variant_id',c.variant,'condition',body->>'condition','quantity',(body->>'quantity')::integer,'unit_cost_cents',cents,'cost_provenance',provenance,'cost_version',0,'acquired_at',stamp,'fifo_tie_id',c.proposed_receipt,'source_tx_id',NULL,'version',0);
  INSERT INTO @g@.inventory_lot VALUES(c.xid,c.proposed_receipt,NULL,after_row,NULL);
 ELSIF op='KEEP' THEN
  IF NOT (body->'keep'='null'::jsonb OR (body->>'keep' ~ '^(0|[1-9][0-9]*)$' AND (body->>'keep')::integer BETWEEN 0 AND 1000000)) THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='VALIDATION'; END IF;
  keep_row:=pg_catalog.jsonb_build_object('user_id',c.owner_id,'variant_id',c.variant,'keep',(body->>'keep')::integer);
 ELSIF op='COST' THEN
  SELECT * INTO l FROM @a@."Lot" WHERE id=(body->>'lot_id')::uuid AND user_id=c.owner_id AND variant_id=c.variant;
  IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='NOT_FOUND'; END IF;
  IF l.version IS DISTINCT FROM (body->>'lot_version')::integer OR l.cost_version IS DISTINCT FROM (body->>'cost_version')::integer THEN RAISE EXCEPTION USING ERRCODE='40001',MESSAGE='PREVIEW_STALE'; END IF;
  IF body->>'reason' IS NULL OR length(pg_catalog.btrim(body->>'reason'))=0 THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='VALIDATION'; END IF;
  IF EXISTS(SELECT 1 FROM @a@."ReservationAllocation" p JOIN @a@."Reservation" r ON r.id=p.reservation_id AND r.current_revision_id=p.revision_id WHERE p.lot_id=l.id AND r.status IN ('PENDING','PROCESSING')) THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='RESERVED_COST_REVIEW_REQUIRED'; END IF;
  before_row:=pg_catalog.to_jsonb(l); after_row:=before_row||pg_catalog.jsonb_build_object('unit_cost_cents',cents,'cost_provenance',provenance,'cost_version',l.cost_version+1);
  INSERT INTO @g@.inventory_lot VALUES(c.xid,l.id,before_row,after_row,NULL);
  audit:=pg_catalog.jsonb_build_object('id',c.proposed_receipt,'lot_id',l.id,'before_cents',l.unit_cost_cents,'after_cents',cents,'before_provenance',l.cost_provenance,'after_provenance',provenance,'prior_cost_version',l.cost_version,'reason',body->>'reason','actor_id',c.actor,'created_at',stamp,'created_receipt_id',c.proposed_receipt);
 ELSE
  IF op='RECLASSIFY' AND (body->>'to_condition' NOT IN ('NM','LP','MP','HP','DAMAGED') OR body->>'to_condition'=body->>'condition') THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='VALIDATION'; END IF;
  FOR cond IN SELECT unnest(enum_range(NULL::@a@."Condition")) LOOP
   SELECT (coalesce((SELECT sum(quantity) FROM @a@."Lot" WHERE user_id=c.owner_id AND variant_id=c.variant AND condition=cond),0)-coalesce((SELECT sum(quantity) FROM @a@."Listing" WHERE seller_id=c.owner_id AND variant_id=c.variant AND condition=cond AND status='ACTIVE'),0)-coalesce((SELECT sum(quantity) FROM @a@."Reservation" WHERE seller_id=c.owner_id AND variant_id=c.variant AND condition=cond AND status IN ('PENDING','PROCESSING')),0))::integer INTO budget;
   IF budget<0 THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='INVENTORY_INVARIANT'; END IF;
   condition_budget:=condition_budget||pg_catalog.jsonb_build_object(cond,budget);
  END LOOP;
  SELECT sum(value::integer)::integer INTO budget FROM pg_catalog.jsonb_each_text(condition_budget);
  IF op<>'TRIM' THEN budget:=(condition_budget->>(body->>'condition'))::integer; END IF;
  IF op<>'RECLASSIFY' THEN budget:=least(budget,greatest(0,owned-keep_count)); END IF;
  requested:=CASE WHEN op='TRIM' THEN budget ELSE (body->>'quantity')::integer END;
  IF requested>budget THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='STOCK_PROTECTED'; END IF;
  remain:=requested;
  FOR l IN SELECT * FROM @a@."Lot" WHERE user_id=c.owner_id AND variant_id=c.variant AND quantity>0 AND (op='TRIM' OR condition=(body->>'condition')::@a@."Condition") ORDER BY acquired_at,fifo_tie_id,id LOOP
   SELECT coalesce(sum(p.quantity),0)::integer INTO pinned FROM @a@."ReservationAllocation" p JOIN @a@."Reservation" r ON r.id=p.reservation_id AND r.current_revision_id=p.revision_id WHERE p.lot_id=l.id AND r.status IN ('PENDING','PROCESSING');
   take:=least(remain,l.quantity-pinned,(condition_budget->>l.condition::text)::integer);
   IF take>0 THEN
    before_row:=pg_catalog.to_jsonb(l); after_row:=before_row||pg_catalog.jsonb_build_object('quantity',l.quantity-take,'version',l.version+1);
    INSERT INTO @g@.inventory_lot VALUES(c.xid,l.id,before_row,after_row,pg_catalog.jsonb_build_object('adjustment_id',c.proposed_receipt,'lot_id',l.id,'variant_id',c.variant,'condition',l.condition,'quantity',take,'source_unit_cost_cents',l.unit_cost_cents,'cost_provenance',l.cost_provenance));
    IF op='RECLASSIFY' THEN
     after_row:=before_row||pg_catalog.jsonb_build_object('id',pg_catalog.md5(c.proposed_receipt::text||l.id::text)::uuid,'quantity',take,'condition',body->>'to_condition','source_tx_id',NULL,'version',0);
     INSERT INTO @g@.inventory_lot VALUES(c.xid,(after_row->>'id')::uuid,NULL,after_row,NULL);
    END IF;
    remain:=remain-take; condition_budget:=condition_budget||pg_catalog.jsonb_build_object(l.condition,(condition_budget->>l.condition::text)::integer-take);
   END IF;
  END LOOP;
  IF remain<>0 THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='INVENTORY_INVARIANT'; END IF;
  audit:=pg_catalog.jsonb_build_object('id',c.proposed_receipt,'user_id',c.owner_id,'kind',op,'reason','Owner inventory adjustment','actor_id',c.actor,'created_at',stamp,'created_receipt_id',c.proposed_receipt);
 END IF;
 INSERT INTO @g@.inventory_plan VALUES(c.xid,op,stamp,body,keep_row,audit);
 RETURN pg_catalog.jsonb_build_object('operation',op,'keep',keep_row,'audit',audit,'lots',coalesce((SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('before',z.before_row,'after',z.after_row,'allocation',z.allocation) ORDER BY z.id) FROM @g@.inventory_lot z WHERE z.xid=c.xid),'[]'::jsonb));
END $fn$;

CREATE FUNCTION @g@.inventory_check_v1() RETURNS trigger LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE c @g@.context; p @g@.inventory_plan; ok boolean:=false;
BEGIN
 CASE TG_TABLE_NAME
 WHEN 'Lot' THEN
  IF TG_OP IN ('INSERT','UPDATE') THEN ok:=EXISTS(SELECT 1 FROM @g@.inventory_lot WHERE xid=c.xid AND id=NEW.id AND after_row=pg_catalog.to_jsonb(NEW) AND CASE WHEN TG_OP='INSERT' THEN before_row IS NULL ELSE before_row=pg_catalog.to_jsonb(OLD) END); END IF;
 WHEN 'KeepOverride' THEN
  IF TG_OP IN ('INSERT','UPDATE') THEN ok:=p.operation='KEEP' AND pg_catalog.to_jsonb(NEW)=p.keep_row AND (TG_OP='INSERT' OR (OLD.user_id=c.owner_id AND OLD.variant_id=c.variant)); END IF;
 WHEN 'CostCorrection' THEN IF TG_OP='INSERT' THEN ok:=p.operation='COST' AND pg_catalog.to_jsonb(NEW)=p.audit; END IF;
 WHEN 'StockAdjustment' THEN IF TG_OP='INSERT' THEN ok:=p.operation IN ('REMOVE','TRIM','RECLASSIFY') AND pg_catalog.to_jsonb(NEW)=p.audit; END IF;
 WHEN 'StockAdjustmentAllocation' THEN IF TG_OP='INSERT' THEN ok:=EXISTS(SELECT 1 FROM @g@.inventory_lot WHERE xid=c.xid AND allocation=pg_catalog.to_jsonb(NEW)); END IF;
 WHEN 'StockVersion' THEN IF TG_OP='UPDATE' THEN ok:=NEW.user_id=c.owner_id AND NEW.variant_id=c.variant AND NEW.user_id=OLD.user_id AND NEW.variant_id=OLD.variant_id AND OLD.version=c.initial_stock_version AND NEW.version=OLD.version+1; END IF;
 WHEN 'MutationReceipt' THEN IF TG_OP='INSERT' THEN ok:=c.fresh_receipt IS NULL AND NEW.id=c.proposed_receipt AND NEW.principal_id=c.principal AND NEW.command=c.command AND NEW.client_key=c.client_key AND NEW.payload_hash=c.payload_hash AND NEW.resource_kind='Inventory' AND NEW.resource_id=c.proposed_receipt AND NEW.result_version=c.initial_stock_version+1 AND NEW.outcome='ACCEPTED'; END IF;
 WHEN 'Outbox' THEN IF TG_OP='INSERT' THEN ok:=NEW.id=c.proposed_receipt AND NEW.effect_id=c.proposed_receipt AND NEW.event_type='InventoryChanged' AND NEW.effect_type='Inventory' AND NEW.payload='{}'::jsonb AND NEW.event_ordinal=0 AND NEW.status='PENDING' AND NEW.attempts=0; END IF;
 END CASE;
 IF NOT coalesce(ok,false) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='inventory scope denied'; END IF;
 RETURN NEW;
END $fn$;
CREATE FUNCTION @a@.seal_inventory_v1(receipt_id uuid) RETURNS void LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE c @g@.context; p @g@.inventory_plan;
BEGIN
 IF pg_catalog.current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION USING ERRCODE='0A000',MESSAGE='unsupported transaction isolation'; END IF;
 SELECT * INTO c FROM @g@.context WHERE xid=pg_catalog.pg_current_xact_id() AND backend=pg_catalog.pg_backend_pid() AND login=session_user AND recipe='INVENTORY' AND phase='READY';
 IF NOT FOUND OR c.fresh_receipt IS DISTINCT FROM receipt_id OR c.proposed_receipt IS DISTINCT FROM receipt_id THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='fresh inventory receipt required'; END IF;
 SELECT * INTO STRICT p FROM @g@.inventory_plan WHERE xid=c.xid;
 IF EXISTS(SELECT 1 FROM @g@.inventory_lot z LEFT JOIN @a@."Lot" l ON l.id=z.id WHERE z.xid=c.xid AND (l.id IS NULL OR pg_catalog.to_jsonb(l)<>z.after_row))
  OR EXISTS(SELECT 1 FROM @g@.inventory_lot z WHERE z.xid=c.xid AND z.allocation IS NOT NULL AND NOT EXISTS(SELECT 1 FROM @a@."StockAdjustmentAllocation" s WHERE pg_catalog.to_jsonb(s)=z.allocation))
  OR (p.operation='KEEP' AND NOT EXISTS(SELECT 1 FROM @a@."KeepOverride" k WHERE k.user_id=c.owner_id AND k.variant_id=c.variant AND pg_catalog.to_jsonb(k)=p.keep_row))
  OR (p.operation='COST' AND NOT EXISTS(SELECT 1 FROM @a@."CostCorrection" k WHERE k.id=c.proposed_receipt AND pg_catalog.to_jsonb(k)=p.audit))
  OR (p.operation IN ('REMOVE','TRIM','RECLASSIFY') AND NOT EXISTS(SELECT 1 FROM @a@."StockAdjustment" s WHERE s.id=c.proposed_receipt AND pg_catalog.to_jsonb(s)=p.audit))
  OR NOT EXISTS(SELECT 1 FROM @a@."StockVersion" WHERE user_id=c.owner_id AND variant_id=c.variant AND version=c.initial_stock_version+1)
  OR NOT EXISTS(SELECT 1 FROM @a@."Outbox" WHERE id=receipt_id) THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='inventory truth mismatch'; END IF;
 UPDATE @g@.context SET phase='SEALED' WHERE xid=c.xid;
 SET CONSTRAINTS ALL IMMEDIATE;
END $fn$;
REVOKE ALL ON @g@.inventory_plan,@g@.inventory_lot FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION @a@.plan_inventory_v1(jsonb),@a@.seal_inventory_v1(uuid),@g@.inventory_check_v1() FROM PUBLIC;
$ddl$,'@a@',a),'@g@',g),'@j@',j);
-- Clone the frozen owner entry with an inventory-only registry check. Preserve
-- every auth/reentry/principal/serialization predicate; add JOB-context exclusion.
SELECT pg_catalog.pg_get_functiondef(p.oid) INTO STRICT base FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname=current_schema() AND p.proname='enter_owner_v1';
IF pg_catalog.strpos(base,'recipe_name NOT IN (''LISTING'',''ADJUSTMENT'',''OUTBOX'')')=0 THEN RAISE EXCEPTION 'inventory owner source mismatch'; END IF;
base:=pg_catalog.replace(base,'enter_owner_v1(','enter_inventory_v1(');
base:=pg_catalog.replace(base,'recipe_name NOT IN (''LISTING'',''ADJUSTMENT'',''OUTBOX'')','recipe_name<>''INVENTORY''');
base:=pg_catalog.replace(base,' IF EXISTS(SELECT 1 FROM '||g||'.context WHERE xid=pg_catalog.pg_current_xact_id())',' IF EXISTS(SELECT 1 FROM '||j||'.context WHERE xid=pg_catalog.pg_current_xact_id()) OR EXISTS(SELECT 1 FROM '||g||'.context WHERE xid=pg_catalog.pg_current_xact_id())');
EXECUTE base;
EXECUTE 'REVOKE ALL ON FUNCTION '||a||'.enter_inventory_v1(text,uuid,uuid,uuid,uuid,text,text,uuid) FROM PUBLIC';
SELECT pg_catalog.pg_get_functiondef(p.oid) INTO STRICT base FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname=current_schema()||'_guard' AND p.proname='admit_v1';
SELECT pg_catalog.pg_get_functiondef(p.oid) INTO STRICT extra FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname=current_schema()||'_guard' AND p.proname='inventory_check_v1';
extra:=pg_catalog.split_part(pg_catalog.split_part(extra,' CASE TG_TABLE_NAME',2),' RETURN NEW;',1);
IF extra='' OR pg_catalog.strpos(base,' IF c.phase<>''READY''')=0 THEN RAISE EXCEPTION 'inventory gate source mismatch'; END IF;
base:=pg_catalog.replace(base,'admitted boolean:=false; expected jsonb;','admitted boolean:=false; expected jsonb; inventory '||g||'.inventory_plan;');
base:=pg_catalog.replace(base,' IF c.phase<>''READY''',' IF c.recipe=''INVENTORY'' AND c.phase=''READY'' THEN
 SELECT * INTO STRICT inventory FROM '||g||'.inventory_plan WHERE xid=c.xid;
 IF NOT EXISTS(SELECT 1 FROM '||g||'.command WHERE login=session_user AND command=c.command AND recipe=c.recipe AND revision=1) OR NOT EXISTS(SELECT 1 FROM '||g||'.permission WHERE recipe=c.recipe AND relation_name=TG_TABLE_NAME AND operation=TG_OP) THEN RAISE EXCEPTION USING ERRCODE=''42501'',MESSAGE=''inventory admission denied''; END IF;
 CASE TG_TABLE_NAME'||pg_catalog.replace(extra,'p.','inventory.')||' RETURN NEW; END IF;
 IF c.phase<>''READY''');
EXECUTE base;
EXECUTE 'DROP FUNCTION '||g||'.inventory_check_v1()';
SELECT pg_catalog.pg_get_functiondef(p.oid) INTO STRICT base FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname=current_schema() AND p.proname='seal_write_v1';
base:=pg_catalog.replace(base,' IF c.recipe=''DEAL'' THEN',' IF c.recipe=''INVENTORY'' THEN PERFORM '||a||'.seal_inventory_v1(receipt_id); RETURN; END IF;
 IF c.recipe=''DEAL'' THEN');
EXECUTE base;
END $install$;
COMMIT;
