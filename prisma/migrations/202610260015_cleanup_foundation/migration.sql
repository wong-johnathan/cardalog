-- Closed synchronous per-deal cleanup foundation. No production registration.
-- Initial disable/revocation and bounded scheduling remain B2/B8 policy.
BEGIN;
DO $install$
DECLARE a text:=pg_catalog.quote_ident(current_schema()); g text:=pg_catalog.quote_ident(current_schema()||'_guard'); j text:=pg_catalog.quote_ident(current_schema()||'_jobs'); base text; extra text;
BEGIN
EXECUTE pg_catalog.replace(pg_catalog.replace(pg_catalog.replace($ddl$
ALTER TABLE @g@.command DROP CONSTRAINT command_recipe_check;
ALTER TABLE @g@.command ADD CHECK(recipe IN ('LISTING','ADJUSTMENT','OUTBOX','COMPLETE','AUTH_REGISTER','SUBJECT_INIT','SUBJECT_EFFECT','DEAL','COST_RECONCILE','DISABLE_CLEANUP'));
INSERT INTO @g@.permission VALUES ('DISABLE_CLEANUP','Reservation','UPDATE'),('DISABLE_CLEANUP','StockVersion','UPDATE'),('DISABLE_CLEANUP','MutationReceipt','INSERT'),('DISABLE_CLEANUP','Outbox','INSERT');
CREATE FUNCTION @a@.enter_cleanup_v1(cmd text,subject uuid,target_id uuid,expected_seller uuid,expected_buyer uuid,expected_variant uuid,delivery_key text,request_hash text,receipt_id uuid) RETURNS uuid LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE seller uuid; buyer uuid; variant uuid; listing uuid; v_revision uuid; pid uuid;
BEGIN
 IF pg_catalog.current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION USING ERRCODE='0A000',MESSAGE='unsupported transaction isolation'; END IF;
 IF EXISTS(SELECT 1 FROM @g@.context WHERE xid=pg_catalog.pg_current_xact_id()) OR EXISTS(SELECT 1 FROM @j@.context WHERE xid=pg_catalog.pg_current_xact_id()) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='mutation reentry denied'; END IF;
 IF NOT EXISTS(SELECT 1 FROM @g@.command WHERE login=session_user AND command=cmd AND recipe='DISABLE_CLEANUP' AND revision=1)
  OR NOT EXISTS(SELECT 1 FROM @j@.subject_capability WHERE login=session_user AND subject_id=subject)
  OR receipt_id IS NULL OR delivery_key IS NULL OR octet_length(delivery_key) NOT BETWEEN 1 AND 128 OR request_hash IS NULL OR request_hash !~ '^[0-9a-f]{64}$' THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='FORBIDDEN'; END IF;
 SELECT seller_id,buyer_id,variant_id,listing_id,current_revision_id INTO seller,buyer,variant,listing,v_revision FROM @a@."Reservation" WHERE id=target_id;
 IF NOT FOUND OR seller IS DISTINCT FROM expected_seller OR buyer IS DISTINCT FROM expected_buyer OR variant IS DISTINCT FROM expected_variant OR subject NOT IN (seller,buyer) OR seller=buyer THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='FORBIDDEN'; END IF;
 -- Deliberate r4 exception: disabled party ONLY. Never seek the counterpart.
 PERFORM id FROM @a@."User" WHERE id=subject FOR UPDATE;
 IF NOT EXISTS(SELECT 1 FROM @a@."User" WHERE id=subject AND disabled_at IS NOT NULL) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='FORBIDDEN'; END IF;
 IF NOT EXISTS(SELECT 1 FROM @a@."Reservation" WHERE id=target_id AND seller_id=seller AND buyer_id=buyer AND variant_id=variant AND listing_id=listing AND current_revision_id=v_revision) THEN RAISE EXCEPTION USING ERRCODE='40001',MESSAGE='LOCK_PLAN_CHANGED'; END IF;
 PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('principal:disable-cleanup.v1',3));
 SELECT id INTO pid FROM @a@."MutationPrincipal" WHERE kind='WORKER' AND service_name='disable-cleanup.v1';
 IF pid IS NULL THEN pid:=pg_catalog.gen_random_uuid(); END IF;
 SET CONSTRAINTS @g@.guard_lifecycle DEFERRED;
 INSERT INTO @g@.context(xid,backend,login,command,recipe,phase,actor,owner_id,variant,principal,client_key,payload_hash,proposed_receipt,target,buyer,listing,revision_id,service_name)
 VALUES(pg_catalog.pg_current_xact_id(),pg_catalog.pg_backend_pid(),session_user,cmd,'DISABLE_CLEANUP','AUTH_LOCKED',subject,seller,variant,pid,delivery_key,request_hash,receipt_id,target_id,buyer,listing,v_revision,'disable-cleanup.v1');
 INSERT INTO @g@.member_user VALUES(pg_catalog.pg_current_xact_id(),subject);
 IF NOT EXISTS(SELECT 1 FROM @a@."MutationPrincipal" WHERE id=pid) THEN
  INSERT INTO @g@.ticket VALUES(pg_catalog.pg_current_xact_id(),'MutationPrincipal','INSERT',pg_catalog.jsonb_build_object('id',pid,'kind','WORKER','user_id',NULL,'service_name','disable-cleanup.v1'));
  INSERT INTO @a@."MutationPrincipal"(id,kind,service_name) VALUES(pid,'WORKER','disable-cleanup.v1');
  DELETE FROM @g@.ticket WHERE xid=pg_catalog.pg_current_xact_id();
 END IF;
 PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(pid::text||':'||cmd||':'||delivery_key,1));
 RETURN pid;
END $fn$;

CREATE FUNCTION @g@.cleanup_check_v1() RETURNS trigger LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE c @g@.context; ok boolean:=false;
BEGIN
 CASE TG_TABLE_NAME
 WHEN 'Reservation' THEN
  IF TG_OP='UPDATE' THEN ok:=OLD.id=c.target AND OLD.seller_id=c.owner_id AND OLD.buyer_id=c.buyer AND OLD.variant_id=c.variant AND OLD.listing_id=c.listing AND OLD.current_revision_id=c.revision_id AND OLD.status='PENDING' AND NEW.status='CANCELLED' AND NEW.cancellation_reason='DISABLED_PARTY' AND NEW.version=OLD.version+1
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
 IF NOT coalesce(ok,false) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='cleanup scope denied'; END IF;
 RETURN NEW;
END $fn$;
CREATE FUNCTION @a@.seal_cleanup_v1(receipt_id uuid) RETURNS void LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE c @g@.context;
BEGIN
 IF pg_catalog.current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION USING ERRCODE='0A000',MESSAGE='unsupported transaction isolation'; END IF;
 SELECT * INTO c FROM @g@.context WHERE xid=pg_catalog.pg_current_xact_id() AND backend=pg_catalog.pg_backend_pid() AND login=session_user AND phase='READY' AND recipe='DISABLE_CLEANUP';
 IF NOT FOUND OR c.fresh_receipt IS DISTINCT FROM receipt_id OR c.proposed_receipt IS DISTINCT FROM receipt_id THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='fresh cleanup receipt required'; END IF;
 IF NOT EXISTS(SELECT 1 FROM @a@."MutationReceipt" m JOIN @a@."Reservation" r ON r.id=m.resource_id JOIN @g@.member_row p ON p.xid=c.xid AND p.relation_name='Reservation' AND p.id=r.id WHERE m.id=receipt_id AND m.resource_kind='Reservation' AND m.resource_id=c.target AND m.outcome='CANCELLED' AND m.result_version=r.version AND r.version=p.initial_version+1 AND r.status='CANCELLED')
  OR NOT EXISTS(SELECT 1 FROM @a@."StockVersion" WHERE user_id=c.owner_id AND variant_id=c.variant AND version=c.initial_stock_version+1)
  OR NOT EXISTS(SELECT 1 FROM @a@."Outbox" WHERE id=receipt_id)
  OR EXISTS(SELECT 1 FROM @a@."Transfer" WHERE reservation_id=c.target) THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='cleanup truth mismatch'; END IF;
 UPDATE @g@.context SET phase='SEALED' WHERE xid=c.xid;
 SET CONSTRAINTS ALL IMMEDIATE;
END $fn$;
REVOKE EXECUTE ON FUNCTION @a@.enter_cleanup_v1(text,uuid,uuid,uuid,uuid,uuid,text,text,uuid),@a@.seal_cleanup_v1(uuid),@g@.cleanup_check_v1() FROM PUBLIC;
$ddl$,'@a@',a),'@g@',g),'@j@',j);
SELECT pg_catalog.pg_get_functiondef(p.oid) INTO STRICT base FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname=current_schema()||'_guard' AND p.proname='admit_v1' AND p.pronargs=0;
SELECT pg_catalog.pg_get_functiondef(p.oid) INTO STRICT extra FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname=current_schema()||'_guard' AND p.proname='cleanup_check_v1' AND p.pronargs=0;
extra:=pg_catalog.split_part(pg_catalog.split_part(extra,' CASE TG_TABLE_NAME',2),' RETURN NEW;',1);
IF extra='' OR pg_catalog.strpos(base,' IF c.phase<>''READY''')=0 THEN RAISE EXCEPTION 'fixed gate migration source mismatch'; END IF;
base:=pg_catalog.replace(base,' IF c.phase<>''READY''',' IF c.recipe=''DISABLE_CLEANUP'' AND c.phase=''READY'' THEN
 IF NOT EXISTS(SELECT 1 FROM '||g||'.command WHERE login=session_user AND command=c.command AND recipe=c.recipe AND revision=1) OR NOT EXISTS(SELECT 1 FROM '||g||'.permission WHERE recipe=c.recipe AND relation_name=TG_TABLE_NAME AND operation=TG_OP) THEN RAISE EXCEPTION USING ERRCODE=''42501'',MESSAGE=''cleanup admission denied''; END IF;
 CASE TG_TABLE_NAME'||extra||' RETURN NEW; END IF;
 IF c.phase<>''READY''');
EXECUTE base;
EXECUTE 'DROP FUNCTION '||g||'.cleanup_check_v1()';
SELECT pg_catalog.pg_get_functiondef(p.oid) INTO STRICT base FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname=current_schema() AND p.proname='prepare_stock_domain_v1' AND p.pronargs=0;
base:=pg_catalog.replace(base,'SELECT id FROM '||g||'.member_user WHERE xid=c.xid AND (id=c.owner_id OR c.recipe=''COMPLETE'') ORDER BY id','SELECT id FROM '||g||'.member_user WHERE xid=c.xid AND (id=c.owner_id OR c.recipe=''COMPLETE'') UNION SELECT c.owner_id WHERE c.recipe=''DISABLE_CLEANUP'' ORDER BY id');
-- A pending reservation already has seller stock. Cleanup MUST NOT create a
-- missing counterpart stock sentinel via FK/User locks after the User stage.
base:=pg_catalog.replace(base,'  INSERT INTO '||g||'.ticket VALUES(c.xid,''StockVersion''','  IF c.recipe<>''DISABLE_CLEANUP'' THEN
  INSERT INTO '||g||'.ticket VALUES(c.xid,''StockVersion''');
base:=pg_catalog.replace(base,'  DELETE FROM '||g||'.ticket WHERE xid=c.xid;','  DELETE FROM '||g||'.ticket WHERE xid=c.xid;
  END IF;');
base:=pg_catalog.replace(base,' IF c.recipe=''COMPLETE'' AND NOT EXISTS',' IF c.recipe IN (''COMPLETE'',''DISABLE_CLEANUP'') AND NOT EXISTS');
base:=pg_catalog.replace(base,' UPDATE '||g||'.context SET phase=''READY''',' IF c.recipe=''DISABLE_CLEANUP'' AND NOT EXISTS(SELECT 1 FROM '||a||'."Reservation" WHERE id=c.target AND status=''PENDING'') THEN RAISE EXCEPTION USING ERRCODE=''42501'',MESSAGE=''cleanup target is terminal''; END IF;
 UPDATE '||g||'.context SET phase=''READY''');
EXECUTE base;
SELECT pg_catalog.pg_get_functiondef(p.oid) INTO STRICT base FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname=current_schema() AND p.proname='seal_write_v1' AND p.pronargs=1;
base:=pg_catalog.replace(base,' IF c.recipe=''DEAL'' THEN',' IF c.recipe=''DISABLE_CLEANUP'' THEN PERFORM '||a||'.seal_cleanup_v1(receipt_id); RETURN; END IF;
 IF c.recipe=''DEAL'' THEN');
EXECUTE base;
END $install$;
COMMIT;
