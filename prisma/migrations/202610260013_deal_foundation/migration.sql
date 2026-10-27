-- Fixed DEAL construction foundation, approved r2; no command or LOGIN grants.
BEGIN;
DO $install$
DECLARE a text:=pg_catalog.quote_ident(current_schema()); g text:=pg_catalog.quote_ident(current_schema()||'_guard'); j text:=pg_catalog.quote_ident(current_schema()||'_jobs'); t text; base text; extra text; grantee_name text;
BEGIN
EXECUTE pg_catalog.replace(pg_catalog.replace(pg_catalog.replace($ddl$
ALTER TABLE @g@.command DROP CONSTRAINT command_recipe_check;
ALTER TABLE @g@.command ADD CHECK(recipe IN ('LISTING','ADJUSTMENT','OUTBOX','COMPLETE','AUTH_REGISTER','SUBJECT_INIT','SUBJECT_EFFECT','DEAL'));
CREATE TABLE @g@.planned_deal(xid xid8 PRIMARY KEY REFERENCES @g@.context ON DELETE RESTRICT, quantity integer NOT NULL, version integer NOT NULL, condition @a@."Condition" NOT NULL, price bigint NOT NULL);
INSERT INTO @g@.permission VALUES ('DEAL','Reservation','INSERT'),('DEAL','ReservationRevision','INSERT'),('DEAL','ReservationAllocation','INSERT'),('DEAL','Listing','UPDATE'),('DEAL','StockVersion','UPDATE'),('DEAL','MutationReceipt','INSERT'),('DEAL','Outbox','INSERT');

CREATE FUNCTION @a@.enter_deal_v1(cmd text,actor_id uuid,session_id uuid,listing_id uuid,buyer_id uuid,expected_seller uuid,expected_variant uuid,new_reservation uuid,new_revision uuid,delivery_key text,request_hash text,receipt_id uuid) RETURNS uuid LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
#variable_conflict use_variable
DECLARE seller uuid; variant_id uuid; uid uuid; pid uuid; disabled timestamptz;
BEGIN
 IF pg_catalog.current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION USING ERRCODE='0A000',MESSAGE='unsupported transaction isolation'; END IF;
 IF EXISTS(SELECT 1 FROM @g@.context WHERE xid=pg_catalog.pg_current_xact_id()) OR EXISTS(SELECT 1 FROM @j@.context WHERE xid=pg_catalog.pg_current_xact_id()) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='mutation reentry denied'; END IF;
 IF NOT EXISTS(SELECT 1 FROM @g@.command WHERE login=session_user AND command=cmd AND recipe='DEAL' AND revision=1)
  OR actor_id IS NULL OR buyer_id IS NULL OR new_reservation IS NULL OR new_revision IS NULL OR receipt_id IS NULL
  OR delivery_key IS NULL OR octet_length(delivery_key) NOT BETWEEN 1 AND 128 OR request_hash IS NULL OR request_hash !~ '^[0-9a-f]{64}$' THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='mutation command denied'; END IF;
 SELECT seller_id,l.variant_id INTO seller,variant_id FROM @a@."Listing" l WHERE id=listing_id;
 IF NOT FOUND OR seller IS DISTINCT FROM expected_seller OR variant_id IS DISTINCT FROM expected_variant OR seller=buyer_id OR actor_id NOT IN (seller,buyer_id) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='mutation scope denied'; END IF;
 FOR uid IN SELECT id FROM @a@."User" WHERE id IN (seller,buyer_id) ORDER BY id FOR UPDATE LOOP
  SELECT disabled_at INTO disabled FROM @a@."User" WHERE id=uid;
  IF disabled IS NOT NULL THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='FORBIDDEN'; END IF;
 END LOOP;
 IF NOT EXISTS(SELECT 1 FROM @a@."User" WHERE id=buyer_id) OR NOT EXISTS(SELECT 1 FROM @a@."Session" WHERE id=session_id AND user_id=actor_id AND revoked_at IS NULL AND expires_at>pg_catalog.clock_timestamp()) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='FORBIDDEN'; END IF;
 IF NOT EXISTS(SELECT 1 FROM @a@."Listing" l WHERE l.id=listing_id AND l.seller_id=seller AND l.variant_id=variant_id) THEN RAISE EXCEPTION USING ERRCODE='40001',MESSAGE='LOCK_PLAN_CHANGED'; END IF;
 SELECT id INTO pid FROM @a@."MutationPrincipal" WHERE user_id=actor_id AND kind='USER';
 IF pid IS NULL THEN pid:=pg_catalog.gen_random_uuid(); END IF;
 SET CONSTRAINTS @g@.guard_lifecycle DEFERRED;
 INSERT INTO @g@.context(xid,backend,login,command,recipe,phase,actor,owner_id,variant,principal,client_key,payload_hash,proposed_receipt,target,buyer,listing,revision_id)
 VALUES(pg_catalog.pg_current_xact_id(),pg_catalog.pg_backend_pid(),session_user,cmd,'DEAL','AUTH_LOCKED',actor_id,seller,variant_id,pid,delivery_key,request_hash,receipt_id,new_reservation,buyer_id,listing_id,new_revision);
 INSERT INTO @g@.member_user SELECT pg_catalog.pg_current_xact_id(),id FROM @a@."User" WHERE id IN (seller,buyer_id);
 IF NOT EXISTS(SELECT 1 FROM @a@."MutationPrincipal" WHERE id=pid) THEN
  INSERT INTO @g@.ticket VALUES(pg_catalog.pg_current_xact_id(),'MutationPrincipal','INSERT',pg_catalog.jsonb_build_object('id',pid,'kind','USER','user_id',actor_id,'service_name',NULL));
  INSERT INTO @a@."MutationPrincipal"(id,kind,user_id) VALUES(pid,'USER',actor_id);
  DELETE FROM @g@.ticket WHERE xid=pg_catalog.pg_current_xact_id();
 END IF;
 PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(pid::text||':'||cmd||':'||delivery_key,1));
 RETURN pid;
END $fn$;

ALTER FUNCTION @a@.prepare_write_v1() RENAME TO prepare_stock_domain_v1;
CREATE FUNCTION @a@.prepare_write_v1() RETURNS void LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE c @g@.context;
BEGIN
 IF pg_catalog.current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION USING ERRCODE='0A000',MESSAGE='unsupported transaction isolation'; END IF;
 SELECT * INTO c FROM @g@.context WHERE xid=pg_catalog.pg_current_xact_id() AND backend=pg_catalog.pg_backend_pid() AND login=session_user AND phase='AUTH_LOCKED';
 IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='mutation phase denied'; END IF;
 PERFORM @a@.prepare_stock_domain_v1();
 IF c.recipe='DEAL' THEN
  IF EXISTS(SELECT 1 FROM @a@."Reservation" WHERE id=c.target) OR EXISTS(SELECT 1 FROM @a@."ReservationRevision" WHERE id=c.revision_id)
   OR NOT EXISTS(SELECT 1 FROM @a@."Listing" WHERE id=c.listing AND seller_id=c.owner_id AND variant_id=c.variant AND status='ACTIVE' AND quantity>0) THEN RAISE EXCEPTION USING ERRCODE='40001',MESSAGE='LOCK_PLAN_CHANGED'; END IF;
  INSERT INTO @g@.planned_deal SELECT c.xid,quantity,version,condition,unit_price_cents FROM @a@."Listing" WHERE id=c.listing;
 END IF;
END $fn$;

-- Dedicated trigger delegates no authority: old recipes retain their frozen
-- gate, new DEAL is dispatched by the same immediate gate body below.
CREATE FUNCTION @g@.deal_check_v1() RETURNS trigger LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE c @g@.context; p @g@.planned_deal; ok boolean:=false;
BEGIN
 IF pg_catalog.current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION USING ERRCODE='0A000',MESSAGE='unsupported transaction isolation'; END IF;
 SELECT * INTO c FROM @g@.context WHERE xid=pg_catalog.pg_current_xact_id() AND backend=pg_catalog.pg_backend_pid() AND login=session_user AND recipe='DEAL' AND phase='READY';
 SELECT * INTO p FROM @g@.planned_deal WHERE xid=c.xid;
 IF c.xid IS NULL OR p.xid IS NULL OR NOT EXISTS(SELECT 1 FROM @g@.command WHERE login=session_user AND command=c.command AND recipe='DEAL' AND revision=1)
  OR NOT EXISTS(SELECT 1 FROM @g@.permission WHERE recipe='DEAL' AND relation_name=TG_TABLE_NAME AND operation=TG_OP) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='deal admission denied'; END IF;
 CASE TG_TABLE_NAME
 WHEN 'Reservation' THEN
  IF TG_OP='INSERT' THEN ok:=NEW.id=c.target AND NEW.listing_id=c.listing AND NEW.seller_id=c.owner_id AND NEW.buyer_id=c.buyer AND NEW.variant_id=c.variant AND NEW.condition=p.condition AND NEW.quantity BETWEEN 1 AND p.quantity AND NEW.agreed_unit_price_cents=p.price AND NEW.status='PENDING' AND NEW.version=0 AND NEW.original_revision_id=c.revision_id AND NEW.current_revision_id=c.revision_id AND NEW.created_receipt_id=c.proposed_receipt AND NEW.completed_at IS NULL AND NEW.completed_cause IS NULL; END IF;
 WHEN 'ReservationRevision' THEN
  IF TG_OP='INSERT' THEN ok:=NEW.id=c.revision_id AND NEW.reservation_id=c.target AND NEW.revision_no=1 AND NEW.prior_revision_id IS NULL AND NEW.cost_correction_id IS NULL AND NEW.actor_id=c.actor AND NEW.cause='RESERVE' AND NEW.agreed_unit_price_cents=p.price; END IF;
 WHEN 'ReservationAllocation' THEN
  IF TG_OP='INSERT' THEN ok:=NEW.reservation_id=c.target AND NEW.revision_id=c.revision_id AND NEW.seller_id=c.owner_id AND NEW.variant_id=c.variant AND NEW.condition=p.condition
   AND EXISTS(SELECT 1 FROM @g@.member_row m JOIN @a@."Lot" l ON l.id=m.id WHERE m.xid=c.xid AND m.relation_name='Lot' AND l.id=NEW.lot_id AND l.user_id=c.owner_id AND l.variant_id=c.variant AND l.condition=p.condition AND l.cost_version=NEW.lot_cost_version AND l.version=NEW.lot_version_at_accept AND l.unit_cost_cents IS NOT DISTINCT FROM NEW.source_unit_cost_cents AND l.cost_provenance=NEW.cost_provenance AND NEW.effective_unit_cost_cents=coalesce(l.unit_cost_cents,0) AND NEW.defaulted=(l.unit_cost_cents IS NULL)); END IF;
 WHEN 'Listing' THEN
  IF TG_OP='UPDATE' THEN ok:=OLD.id=c.listing AND NEW.id=c.listing AND (pg_catalog.to_jsonb(OLD)-ARRAY['quantity','version'])=(pg_catalog.to_jsonb(NEW)-ARRAY['quantity','version']) AND OLD.quantity=p.quantity AND OLD.version=p.version AND NEW.quantity BETWEEN 0 AND OLD.quantity-1 AND NEW.version=OLD.version+1; END IF;
 WHEN 'StockVersion' THEN
  IF TG_OP='UPDATE' THEN ok:=NEW.user_id=OLD.user_id AND NEW.user_id=c.owner_id AND NEW.variant_id=OLD.variant_id AND NEW.variant_id=c.variant AND NEW.version=OLD.version+1 AND EXISTS(SELECT 1 FROM @g@.member_stock WHERE xid=c.xid AND owner_id=c.owner_id AND variant=c.variant AND initial_version=OLD.version); END IF;
 WHEN 'Outbox' THEN
  IF TG_OP='INSERT' THEN ok:=NEW.id=c.proposed_receipt AND NEW.event_ordinal=0 AND NEW.status='PENDING' AND NEW.attempts=0 AND NEW.payload='{}'::jsonb AND NEW.effect_id=c.target AND NEW.effect_type='Reservation' AND NEW.event_type='Reserved'; END IF;
 WHEN 'MutationReceipt' THEN
  IF TG_OP='INSERT' THEN ok:=c.fresh_receipt IS NULL AND NEW.id=c.proposed_receipt AND NEW.principal_id=c.principal AND NEW.command=c.command AND NEW.client_key=c.client_key AND NEW.payload_hash=c.payload_hash; END IF;
 ELSE ok:=false;
 END CASE;
 IF NOT coalesce(ok,false) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='deal scope denied'; END IF;
 RETURN NEW;
END $fn$;

CREATE FUNCTION @a@.seal_deal_v1(receipt_id uuid) RETURNS void LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE c @g@.context; p @g@.planned_deal; r_quantity integer;
BEGIN
 IF pg_catalog.current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION USING ERRCODE='0A000',MESSAGE='unsupported transaction isolation'; END IF;
 SELECT * INTO c FROM @g@.context WHERE xid=pg_catalog.pg_current_xact_id() AND backend=pg_catalog.pg_backend_pid() AND login=session_user AND phase='READY' AND recipe='DEAL';
 IF NOT FOUND OR c.fresh_receipt IS DISTINCT FROM receipt_id OR c.proposed_receipt IS DISTINCT FROM receipt_id THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='fresh deal receipt required'; END IF;
 SELECT * INTO STRICT p FROM @g@.planned_deal WHERE xid=c.xid;
 SELECT quantity INTO STRICT r_quantity FROM @a@."Reservation" WHERE id=c.target;
 IF NOT EXISTS(SELECT 1 FROM @a@."MutationReceipt" WHERE id=receipt_id AND resource_kind='Reservation' AND resource_id=c.target AND result_version=0 AND outcome='ACCEPTED')
  OR NOT EXISTS(SELECT 1 FROM @a@."Listing" WHERE id=c.listing AND quantity=p.quantity-r_quantity AND version=p.version+1)
  OR NOT EXISTS(SELECT 1 FROM @a@."StockVersion" WHERE user_id=c.owner_id AND variant_id=c.variant AND version=c.initial_stock_version+1)
  OR NOT EXISTS(SELECT 1 FROM @a@."Outbox" WHERE id=receipt_id)
  OR EXISTS(WITH free AS (
    SELECT l.id,l.acquired_at,l.fifo_tie_id,l.quantity-coalesce((SELECT sum(a.quantity) FROM @a@."ReservationAllocation" a JOIN @a@."Reservation" x ON x.id=a.reservation_id AND x.current_revision_id=a.revision_id WHERE a.lot_id=l.id AND x.status IN ('PENDING','PROCESSING') AND x.id<>c.target),0) q
    FROM @a@."Lot" l WHERE l.user_id=c.owner_id AND l.variant_id=c.variant AND l.condition=p.condition), expected AS (
    SELECT id,greatest(least(q,r_quantity-coalesce(sum(q) OVER(ORDER BY acquired_at,fifo_tie_id,id ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING),0)),0) q FROM free)
    SELECT 1 FROM expected e WHERE e.q<>coalesce((SELECT sum(quantity) FROM @a@."ReservationAllocation" WHERE reservation_id=c.target AND revision_id=c.revision_id AND lot_id=e.id),0))
 THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='deal truth mismatch'; END IF;
 UPDATE @g@.context SET phase='SEALED' WHERE xid=c.xid;
 SET CONSTRAINTS ALL IMMEDIATE;
END $fn$;
CREATE OR REPLACE FUNCTION @a@.seal_write_v1(receipt_id uuid) RETURNS void LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE c @g@.context; existing uuid;
BEGIN
 IF pg_catalog.current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION USING ERRCODE='0A000',MESSAGE='unsupported transaction isolation'; END IF;
 SELECT * INTO c FROM @g@.context WHERE xid=pg_catalog.pg_current_xact_id() AND backend=pg_catalog.pg_backend_pid() AND login=session_user AND phase='READY';
 IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='mutation phase denied'; END IF;
 IF c.recipe='DEAL' THEN PERFORM @a@.seal_deal_v1(receipt_id); RETURN; END IF;
 IF c.job_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM @a@."WorkerJob" WHERE id=c.job_id AND run_id=c.job_run AND fence=c.job_fence AND status='RUNNING' AND lease_until>pg_catalog.clock_timestamp()) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='FORBIDDEN'; END IF;
 IF c.recipe='COMPLETE' AND c.effects=0 THEN
  SELECT t.id INTO existing FROM @a@."Transfer" t JOIN @a@."Reservation" r ON r.id=t.reservation_id WHERE r.id=c.target AND r.status='COMPLETED';
  IF existing IS NULL OR c.fresh_receipt IS DISTINCT FROM receipt_id OR NOT EXISTS(SELECT 1 FROM @a@."MutationReceipt" WHERE id=receipt_id AND resource_kind='Reservation' AND resource_id=c.target AND outcome='COMPLETED' AND result_version=(SELECT version FROM @a@."Reservation" WHERE id=c.target))
   OR EXISTS(SELECT 1 FROM @g@.member_stock m JOIN @a@."StockVersion" s ON s.user_id=m.owner_id AND s.variant_id=m.variant WHERE m.xid=c.xid AND s.version<>m.initial_version) THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='terminal truth mismatch'; END IF;
  UPDATE @g@.context SET phase='SEALED',existing_transfer=existing WHERE xid=c.xid;
  SET CONSTRAINTS ALL IMMEDIATE;
  RETURN;
 END IF;
 PERFORM @a@.seal_domain_v1(receipt_id);
END $fn$;
REVOKE ALL ON TABLE @g@.planned_deal FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION @a@.enter_deal_v1(text,uuid,uuid,uuid,uuid,uuid,uuid,uuid,uuid,text,text,uuid),@a@.prepare_stock_domain_v1(),@a@.prepare_write_v1(),@a@.seal_deal_v1(uuid),@g@.deal_check_v1() FROM PUBLIC;
$ddl$,'@a@',a),'@g@',g),'@j@',j);
-- Renaming the former public API preserves its ACL: explicitly close those
-- former grantees on the new private helper during upgrades too.
FOR grantee_name IN SELECT r.rolname FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace CROSS JOIN LATERAL pg_catalog.aclexplode(coalesce(p.proacl,pg_catalog.acldefault('f',p.proowner))) acl JOIN pg_catalog.pg_roles r ON r.oid=acl.grantee WHERE n.nspname=current_schema() AND p.proname='prepare_stock_domain_v1' AND acl.grantee<>p.proowner AND acl.privilege_type='EXECUTE' LOOP
 EXECUTE pg_catalog.format('REVOKE EXECUTE ON FUNCTION %s.prepare_stock_domain_v1() FROM %I',a,grantee_name);
END LOOP;
-- Compose the frozen prior immediate gate with this closed branch, retaining
-- a single trigger and no independently callable admission/helper escape.
SELECT pg_catalog.pg_get_functiondef(p.oid) INTO STRICT base FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname=current_schema()||'_guard' AND p.proname='admit_v1' AND p.pronargs=0;
SELECT pg_catalog.pg_get_functiondef(p.oid) INTO STRICT extra FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname=current_schema()||'_guard' AND p.proname='deal_check_v1' AND p.pronargs=0;
extra:=pg_catalog.split_part(pg_catalog.split_part(extra,' CASE TG_TABLE_NAME',2),' RETURN NEW;',1);
IF extra='' OR pg_catalog.strpos(base,' IF c.phase<>''READY''')=0 THEN RAISE EXCEPTION 'fixed gate migration source mismatch'; END IF;
base:=pg_catalog.replace(base,'admitted boolean:=false; expected jsonb;','admitted boolean:=false; expected jsonb; p '||g||'.planned_deal; ok boolean:=false;');
base:=pg_catalog.replace(base,' IF c.phase<>''READY''', ' IF c.recipe=''DEAL'' AND c.phase=''READY'' THEN
 SELECT * INTO STRICT p FROM '||g||'.planned_deal WHERE xid=c.xid;
 IF NOT EXISTS(SELECT 1 FROM '||g||'.command WHERE login=session_user AND command=c.command AND recipe=''DEAL'' AND revision=1) OR NOT EXISTS(SELECT 1 FROM '||g||'.permission WHERE recipe=''DEAL'' AND relation_name=TG_TABLE_NAME AND operation=TG_OP) THEN RAISE EXCEPTION USING ERRCODE=''42501'',MESSAGE=''deal admission denied''; END IF;
 CASE TG_TABLE_NAME'||extra||' RETURN NEW; END IF;
 IF c.phase<>''READY''');
EXECUTE base;
EXECUTE 'DROP FUNCTION '||g||'.deal_check_v1()';
SELECT pg_catalog.pg_get_functiondef(p.oid) INTO STRICT base FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname=current_schema() AND p.proname='prepare_stock_domain_v1' AND p.pronargs=0;
base:=pg_catalog.replace(base,'user_id IN (c.owner_id,c.buyer)','(user_id=c.owner_id OR (c.recipe=''COMPLETE'' AND user_id=c.buyer))');
EXECUTE base;
FOREACH t IN ARRAY ARRAY['ReservationRevision','ReservationAllocation'] LOOP
 EXECUTE pg_catalog.format('CREATE TRIGGER guard_effect AFTER INSERT OR UPDATE OR DELETE ON %s.%I FOR EACH ROW EXECUTE FUNCTION %s.effect_v1()',a,t,g);
END LOOP;
END $install$;
COMMIT;
