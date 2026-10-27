-- Seller-only all-affected cost foundation. No production command registration.
BEGIN;
DO $install$
DECLARE a text:=pg_catalog.quote_ident(current_schema()); g text:=pg_catalog.quote_ident(current_schema()||'_guard'); j text:=pg_catalog.quote_ident(current_schema()||'_jobs'); base text; extra text; grantee_name text;
BEGIN
EXECUTE pg_catalog.replace(pg_catalog.replace(pg_catalog.replace($ddl$
ALTER TABLE @g@.command DROP CONSTRAINT command_recipe_check;
ALTER TABLE @g@.command ADD CHECK(recipe IN ('LISTING','ADJUSTMENT','OUTBOX','COMPLETE','AUTH_REGISTER','SUBJECT_INIT','SUBJECT_EFFECT','DEAL','COST_RECONCILE'));
CREATE TABLE @g@.planned_cost(xid xid8 PRIMARY KEY REFERENCES @g@.context ON DELETE RESTRICT,before_cents bigint,before_provenance @a@."CostProvenance" NOT NULL,cost_version integer NOT NULL);
CREATE TABLE @g@.cost_member(xid xid8 REFERENCES @g@.context ON DELETE RESTRICT,reservation uuid NOT NULL,revision uuid NOT NULL,version integer NOT NULL,PRIMARY KEY(xid,reservation));
INSERT INTO @g@.permission VALUES ('COST_RECONCILE','CostCorrection','INSERT'),('COST_RECONCILE','Lot','UPDATE'),('COST_RECONCILE','Reservation','UPDATE'),('COST_RECONCILE','ReservationRevision','INSERT'),('COST_RECONCILE','ReservationAllocation','INSERT'),('COST_RECONCILE','StockVersion','UPDATE'),('COST_RECONCILE','MutationReceipt','INSERT'),('COST_RECONCILE','Outbox','INSERT');

CREATE FUNCTION @a@.enter_cost_v1(cmd text,actor_id uuid,session_id uuid,lot_id uuid,expected_seller uuid,expected_variant uuid,delivery_key text,request_hash text,receipt_id uuid) RETURNS uuid LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
#variable_conflict use_variable
DECLARE seller uuid; variant_id uuid; pid uuid; disabled timestamptz;
BEGIN
 IF pg_catalog.current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION USING ERRCODE='0A000',MESSAGE='unsupported transaction isolation'; END IF;
 IF EXISTS(SELECT 1 FROM @g@.context WHERE xid=pg_catalog.pg_current_xact_id()) OR EXISTS(SELECT 1 FROM @j@.context WHERE xid=pg_catalog.pg_current_xact_id()) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='mutation reentry denied'; END IF;
 IF NOT EXISTS(SELECT 1 FROM @g@.command WHERE login=session_user AND command=cmd AND recipe='COST_RECONCILE' AND revision=1)
  OR actor_id IS NULL OR lot_id IS NULL OR receipt_id IS NULL OR delivery_key IS NULL OR octet_length(delivery_key) NOT BETWEEN 1 AND 128 OR request_hash IS NULL OR request_hash !~ '^[0-9a-f]{64}$' THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='mutation command denied'; END IF;
 SELECT l.user_id,l.variant_id INTO seller,variant_id FROM @a@."Lot" l WHERE l.id=lot_id;
 IF NOT FOUND OR seller IS DISTINCT FROM actor_id OR seller IS DISTINCT FROM expected_seller OR variant_id IS DISTINCT FROM expected_variant THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='mutation scope denied'; END IF;
 SELECT disabled_at INTO disabled FROM @a@."User" WHERE id=seller FOR UPDATE;
 IF NOT FOUND OR disabled IS NOT NULL OR NOT EXISTS(SELECT 1 FROM @a@."Session" WHERE id=session_id AND user_id=actor_id AND revoked_at IS NULL AND expires_at>pg_catalog.clock_timestamp()) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='FORBIDDEN'; END IF;
 IF NOT EXISTS(SELECT 1 FROM @a@."Lot" l WHERE l.id=lot_id AND l.user_id=seller AND l.variant_id=expected_variant) THEN RAISE EXCEPTION USING ERRCODE='40001',MESSAGE='LOCK_PLAN_CHANGED'; END IF;
 SELECT id INTO pid FROM @a@."MutationPrincipal" WHERE user_id=actor_id AND kind='USER';
 IF pid IS NULL THEN pid:=pg_catalog.gen_random_uuid(); END IF;
 SET CONSTRAINTS @g@.guard_lifecycle DEFERRED;
 INSERT INTO @g@.context(xid,backend,login,command,recipe,phase,actor,owner_id,variant,principal,client_key,payload_hash,proposed_receipt,target)
 VALUES(pg_catalog.pg_current_xact_id(),pg_catalog.pg_backend_pid(),session_user,cmd,'COST_RECONCILE','AUTH_LOCKED',actor_id,seller,variant_id,pid,delivery_key,request_hash,receipt_id,lot_id);
 INSERT INTO @g@.member_user VALUES(pg_catalog.pg_current_xact_id(),seller);
 IF NOT EXISTS(SELECT 1 FROM @a@."MutationPrincipal" WHERE id=pid) THEN
  INSERT INTO @g@.ticket VALUES(pg_catalog.pg_current_xact_id(),'MutationPrincipal','INSERT',pg_catalog.jsonb_build_object('id',pid,'kind','USER','user_id',actor_id,'service_name',NULL));
  INSERT INTO @a@."MutationPrincipal"(id,kind,user_id) VALUES(pid,'USER',actor_id);
  DELETE FROM @g@.ticket WHERE xid=pg_catalog.pg_current_xact_id();
 END IF;
 PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(pid::text||':'||cmd||':'||delivery_key,1));
 INSERT INTO @g@.cost_member SELECT pg_catalog.pg_current_xact_id(),r.id,r.current_revision_id,r.version FROM @a@."Reservation" r WHERE r.seller_id=seller AND r.variant_id=expected_variant AND r.status='PENDING' AND EXISTS(SELECT 1 FROM @a@."ReservationAllocation" p WHERE p.reservation_id=r.id AND p.revision_id=r.current_revision_id AND p.lot_id=lot_id);
 RETURN pid;
END $fn$;

ALTER FUNCTION @a@.prepare_write_v1() RENAME TO prepare_deal_domain_v1;
CREATE FUNCTION @a@.prepare_write_v1() RETURNS void LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE c @g@.context;
BEGIN
 IF pg_catalog.current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION USING ERRCODE='0A000',MESSAGE='unsupported transaction isolation'; END IF;
 SELECT * INTO c FROM @g@.context WHERE xid=pg_catalog.pg_current_xact_id() AND backend=pg_catalog.pg_backend_pid() AND login=session_user AND phase='AUTH_LOCKED';
 IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='mutation phase denied'; END IF;
 PERFORM @a@.prepare_deal_domain_v1();
 IF c.recipe='COST_RECONCILE' THEN
  IF EXISTS(WITH current_scope AS (SELECT r.id,r.current_revision_id,r.version FROM @a@."Reservation" r WHERE r.seller_id=c.owner_id AND r.variant_id=c.variant AND r.status='PENDING' AND EXISTS(SELECT 1 FROM @a@."ReservationAllocation" p WHERE p.reservation_id=r.id AND p.revision_id=r.current_revision_id AND p.lot_id=c.target)), planned AS (SELECT reservation,revision,version FROM @g@.cost_member WHERE xid=c.xid)
   (SELECT * FROM current_scope EXCEPT SELECT * FROM planned) UNION ALL (SELECT * FROM planned EXCEPT SELECT * FROM current_scope)) THEN RAISE EXCEPTION USING ERRCODE='40001',MESSAGE='LOCK_PLAN_CHANGED'; END IF;
  INSERT INTO @g@.planned_cost SELECT c.xid,unit_cost_cents,cost_provenance,cost_version FROM @a@."Lot" WHERE id=c.target AND user_id=c.owner_id AND variant_id=c.variant;
  IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='40001',MESSAGE='LOCK_PLAN_CHANGED'; END IF;
 END IF;
END $fn$;

CREATE FUNCTION @g@.cost_check_v1() RETURNS trigger LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE c @g@.context; cost @g@.planned_cost; ok boolean:=false;
BEGIN
 CASE TG_TABLE_NAME
 WHEN 'CostCorrection' THEN
  IF TG_OP='INSERT' THEN ok:=NEW.id=c.proposed_receipt AND NEW.created_receipt_id=c.proposed_receipt AND NEW.lot_id=c.target AND NEW.actor_id=c.actor AND NEW.prior_cost_version=cost.cost_version AND NEW.before_cents IS NOT DISTINCT FROM cost.before_cents AND NEW.before_provenance=cost.before_provenance; END IF;
 WHEN 'Lot' THEN
  IF TG_OP='UPDATE' THEN ok:=OLD.id=c.target AND OLD.user_id=c.owner_id AND OLD.variant_id=c.variant AND (pg_catalog.to_jsonb(OLD)-ARRAY['unit_cost_cents','cost_provenance','cost_version'])=(pg_catalog.to_jsonb(NEW)-ARRAY['unit_cost_cents','cost_provenance','cost_version']) AND OLD.cost_version=cost.cost_version AND NEW.cost_version=OLD.cost_version+1
   AND EXISTS(SELECT 1 FROM @a@."CostCorrection" k WHERE k.id=c.proposed_receipt AND k.after_cents IS NOT DISTINCT FROM NEW.unit_cost_cents AND k.after_provenance=NEW.cost_provenance); END IF;
 WHEN 'ReservationRevision' THEN
  IF TG_OP='INSERT' THEN ok:=NEW.id=pg_catalog.md5(c.proposed_receipt::text||NEW.reservation_id::text)::uuid AND NEW.actor_id=c.actor AND NEW.cause='COST_RECONCILE' AND NEW.cost_correction_id=c.proposed_receipt AND EXISTS(SELECT 1 FROM @g@.cost_member m JOIN @a@."ReservationRevision" prior ON prior.id=m.revision WHERE m.xid=c.xid AND m.reservation=NEW.reservation_id AND NEW.prior_revision_id=m.revision AND NEW.quantity=prior.quantity AND NEW.agreed_unit_price_cents=prior.agreed_unit_price_cents AND NEW.revision_no=prior.revision_no+1); END IF;
 WHEN 'ReservationAllocation' THEN
  IF TG_OP='INSERT' THEN ok:=NEW.revision_id=pg_catalog.md5(c.proposed_receipt::text||NEW.reservation_id::text)::uuid AND EXISTS(SELECT 1 FROM @g@.cost_member m JOIN @a@."ReservationAllocation" prior ON prior.revision_id=m.revision AND prior.reservation_id=m.reservation JOIN @a@."CostCorrection" k ON k.id=c.proposed_receipt
   WHERE m.xid=c.xid AND m.reservation=NEW.reservation_id AND NEW.id=pg_catalog.md5(c.proposed_receipt::text||prior.id::text)::uuid AND NEW.lot_id=prior.lot_id AND NEW.seller_id=prior.seller_id AND NEW.variant_id=prior.variant_id AND NEW.condition=prior.condition AND NEW.ordinal=prior.ordinal AND NEW.quantity=prior.quantity AND NEW.lot_version_at_accept=prior.lot_version_at_accept
   AND NEW.source_unit_cost_cents IS NOT DISTINCT FROM CASE WHEN prior.lot_id=c.target THEN k.after_cents ELSE prior.source_unit_cost_cents END
   AND NEW.cost_provenance=CASE WHEN prior.lot_id=c.target THEN k.after_provenance ELSE prior.cost_provenance END
   AND NEW.effective_unit_cost_cents=CASE WHEN prior.lot_id=c.target THEN coalesce(k.after_cents,0) ELSE prior.effective_unit_cost_cents END
   AND NEW.defaulted=CASE WHEN prior.lot_id=c.target THEN k.after_cents IS NULL ELSE prior.defaulted END
   AND NEW.lot_cost_version=prior.lot_cost_version+CASE WHEN prior.lot_id=c.target THEN 1 ELSE 0 END); END IF;
 WHEN 'Reservation' THEN
  IF TG_OP='UPDATE' THEN ok:=OLD.seller_id=c.owner_id AND OLD.variant_id=c.variant AND OLD.status='PENDING' AND (pg_catalog.to_jsonb(OLD)-ARRAY['current_revision_id','version'])=(pg_catalog.to_jsonb(NEW)-ARRAY['current_revision_id','version']) AND NEW.current_revision_id=pg_catalog.md5(c.proposed_receipt::text||OLD.id::text)::uuid AND NEW.version=OLD.version+1 AND EXISTS(SELECT 1 FROM @g@.cost_member WHERE xid=c.xid AND reservation=OLD.id AND revision=OLD.current_revision_id AND version=OLD.version); END IF;
 WHEN 'StockVersion' THEN
  IF TG_OP='UPDATE' THEN ok:=NEW.user_id=OLD.user_id AND NEW.user_id=c.owner_id AND NEW.variant_id=OLD.variant_id AND NEW.variant_id=c.variant AND NEW.version=OLD.version+1 AND EXISTS(SELECT 1 FROM @g@.member_stock WHERE xid=c.xid AND owner_id=c.owner_id AND variant=c.variant AND initial_version=OLD.version); END IF;
 WHEN 'MutationReceipt' THEN
  IF TG_OP='INSERT' THEN ok:=c.fresh_receipt IS NULL AND NEW.id=c.proposed_receipt AND NEW.principal_id=c.principal AND NEW.command=c.command AND NEW.client_key=c.client_key AND NEW.payload_hash=c.payload_hash; END IF;
 WHEN 'Outbox' THEN
  IF TG_OP='INSERT' THEN ok:=NEW.id=c.proposed_receipt AND NEW.effect_id=c.proposed_receipt AND NEW.event_type='CostReconciled' AND NEW.effect_type='CostCorrection' AND NEW.payload='{}'::jsonb AND NEW.event_ordinal=0 AND NEW.status='PENDING' AND NEW.attempts=0; END IF;
 ELSE ok:=false;
 END CASE;
 IF NOT coalesce(ok,false) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='cost scope denied'; END IF;
 RETURN NEW;
END $fn$;
CREATE FUNCTION @a@.seal_cost_v1(receipt_id uuid) RETURNS void LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE c @g@.context; cost @g@.planned_cost;
BEGIN
 IF pg_catalog.current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION USING ERRCODE='0A000',MESSAGE='unsupported transaction isolation'; END IF;
 SELECT * INTO c FROM @g@.context WHERE xid=pg_catalog.pg_current_xact_id() AND backend=pg_catalog.pg_backend_pid() AND login=session_user AND phase='READY' AND recipe='COST_RECONCILE';
 IF NOT FOUND OR c.fresh_receipt IS DISTINCT FROM receipt_id OR c.proposed_receipt IS DISTINCT FROM receipt_id THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='fresh cost receipt required'; END IF;
 SELECT * INTO STRICT cost FROM @g@.planned_cost WHERE xid=c.xid;
 IF NOT EXISTS(SELECT 1 FROM @a@."MutationReceipt" WHERE id=receipt_id AND resource_kind='CostCorrection' AND resource_id=receipt_id AND result_version=cost.cost_version+1 AND outcome='ACCEPTED')
  OR NOT EXISTS(SELECT 1 FROM @a@."Lot" l JOIN @a@."CostCorrection" k ON k.lot_id=l.id WHERE k.id=receipt_id AND l.id=c.target AND l.cost_version=cost.cost_version+1 AND l.unit_cost_cents IS NOT DISTINCT FROM k.after_cents AND l.cost_provenance=k.after_provenance)
  OR EXISTS(SELECT 1 FROM @g@.cost_member m JOIN @a@."Reservation" r ON r.id=m.reservation WHERE m.xid=c.xid AND (r.status<>'PENDING' OR r.version<>m.version+1 OR r.current_revision_id<>pg_catalog.md5(c.proposed_receipt::text||r.id::text)::uuid))
  OR NOT EXISTS(SELECT 1 FROM @a@."StockVersion" WHERE user_id=c.owner_id AND variant_id=c.variant AND version=c.initial_stock_version+1)
  OR NOT EXISTS(SELECT 1 FROM @a@."Outbox" WHERE id=receipt_id) THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='cost truth mismatch'; END IF;
 UPDATE @g@.context SET phase='SEALED' WHERE xid=c.xid;
 SET CONSTRAINTS ALL IMMEDIATE;
END $fn$;
REVOKE ALL ON TABLE @g@.planned_cost,@g@.cost_member FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION @a@.enter_cost_v1(text,uuid,uuid,uuid,uuid,uuid,text,text,uuid),@a@.prepare_deal_domain_v1(),@a@.prepare_write_v1(),@a@.seal_cost_v1(uuid),@g@.cost_check_v1() FROM PUBLIC;
$ddl$,'@a@',a),'@g@',g),'@j@',j);
-- ALTER FUNCTION RENAME preserves prior wrapper ACLs during a live upgrade.
-- The renamed function is private; close every previous nonowner grant.
FOR grantee_name IN SELECT r.rolname FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace CROSS JOIN LATERAL pg_catalog.aclexplode(coalesce(p.proacl,pg_catalog.acldefault('f',p.proowner))) acl JOIN pg_catalog.pg_roles r ON r.oid=acl.grantee WHERE n.nspname=current_schema() AND p.proname='prepare_deal_domain_v1' AND acl.grantee<>p.proowner AND acl.privilege_type='EXECUTE' LOOP
 EXECUTE pg_catalog.format('REVOKE EXECUTE ON FUNCTION %s.prepare_deal_domain_v1() FROM %I',a,grantee_name);
END LOOP;
-- Frozen prior gate plus one explicit scoped branch, single immediate trigger.
SELECT pg_catalog.pg_get_functiondef(p.oid) INTO STRICT base FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname=current_schema()||'_guard' AND p.proname='admit_v1' AND p.pronargs=0;
SELECT pg_catalog.pg_get_functiondef(p.oid) INTO STRICT extra FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname=current_schema()||'_guard' AND p.proname='cost_check_v1' AND p.pronargs=0;
extra:=pg_catalog.split_part(pg_catalog.split_part(extra,' CASE TG_TABLE_NAME',2),' RETURN NEW;',1);
IF extra='' OR pg_catalog.strpos(base,' IF c.phase<>''READY''')=0 THEN RAISE EXCEPTION 'fixed gate migration source mismatch'; END IF;
base:=pg_catalog.replace(base,'admitted boolean:=false; expected jsonb;','admitted boolean:=false; expected jsonb; cost '||g||'.planned_cost;');
base:=pg_catalog.replace(base,' IF c.phase<>''READY''',' IF c.recipe=''COST_RECONCILE'' AND c.phase=''READY'' THEN
 SELECT * INTO STRICT cost FROM '||g||'.planned_cost WHERE xid=c.xid;
 IF NOT EXISTS(SELECT 1 FROM '||g||'.command WHERE login=session_user AND command=c.command AND recipe=c.recipe AND revision=1) OR NOT EXISTS(SELECT 1 FROM '||g||'.permission WHERE recipe=c.recipe AND relation_name=TG_TABLE_NAME AND operation=TG_OP) THEN RAISE EXCEPTION USING ERRCODE=''42501'',MESSAGE=''cost admission denied''; END IF;
 CASE TG_TABLE_NAME'||extra||' RETURN NEW; END IF;
 IF c.phase<>''READY''');
EXECUTE base;
EXECUTE 'DROP FUNCTION '||g||'.cost_check_v1()';
SELECT pg_catalog.pg_get_functiondef(p.oid) INTO STRICT base FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname=current_schema() AND p.proname='seal_write_v1' AND p.pronargs=1;
base:=pg_catalog.replace(base,' IF c.recipe=''DEAL'' THEN',' IF c.recipe=''COST_RECONCILE'' THEN PERFORM '||a||'.seal_cost_v1(receipt_id); RETURN; END IF;
 IF c.recipe=''DEAL'' THEN');
EXECUTE base;
EXECUTE pg_catalog.format('CREATE TRIGGER guard_effect AFTER INSERT OR UPDATE OR DELETE ON %s."CostCorrection" FOR EACH ROW EXECUTE FUNCTION %s.effect_v1()',a,g);
END $install$;
COMMIT;
