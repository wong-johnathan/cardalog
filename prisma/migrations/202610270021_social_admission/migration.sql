-- B6 social: participant messages/unread, trust (reviews/references) and
-- report-scoped moderation. Forward-only over 001..020; no table/column/index/
-- type/constraint change (Conversation/Message/ReadWatermark/Review/Reference/
-- Report/ModerationAction already exist frozen in 001). This migration only:
-- (a) registers four fixed recipes (MESSAGE/TRUST/REPORT/MODERATION) with their
--     permissions, (b) installs guard_effect triggers so seal can see a
--     non-empty effect set, (c) adds enter/prepare/seal functions, and
-- (d) extends admit_v1 / auth_admit_v1 / seal_write_v1 / prepare_write_v1 via
-- the 016/017/019/020 pg_get_functiondef + string-replacement pattern.
-- Security posture re-asserted: participant/operator scoping only, no EXECUTE
-- to PUBLIC, existing restricted grants preserved. Mirrors the frozen gate.
BEGIN;
DO $install$
DECLARE a text := pg_catalog.quote_ident(current_schema());
 g text := pg_catalog.quote_ident(current_schema() || '_guard');
 j text := pg_catalog.quote_ident(current_schema() || '_jobs');
 base text; extra text; owner_name text; grant_row record;
BEGIN
  -- (1) Recipe permission registry.
  EXECUTE 'ALTER TABLE '||g||'.command DROP CONSTRAINT command_recipe_check';
  EXECUTE 'ALTER TABLE '||g||'.command ADD CHECK(recipe IN (''LISTING'',''ADJUSTMENT'',''OUTBOX'',''COMPLETE'',''AUTH_REGISTER'',''SUBJECT_INIT'',''SUBJECT_EFFECT'',''DEAL'',''COST_RECONCILE'',''DISABLE_CLEANUP'',''INVENTORY'',''ADJUST'',''CANCEL'',''FINANCIAL_CORRECTION'',''SESSION_LOGIN'',''SESSION_LOGOUT'',''TOKEN_ISSUE'',''PASSWORD_RESET'',''PASSWORD_CHANGE'',''TOKEN_CONSUME'',''PREFERENCES'',''MESSAGE'',''TRUST'',''REPORT'',''MODERATION''))';
  EXECUTE 'INSERT INTO '||g||'.permission VALUES '
    ||'(''MESSAGE'',''Conversation'',''INSERT''),(''MESSAGE'',''Message'',''INSERT''),(''MESSAGE'',''ReadWatermark'',''INSERT''),(''MESSAGE'',''ReadWatermark'',''UPDATE''),(''MESSAGE'',''MutationReceipt'',''INSERT''),'
    ||'(''TRUST'',''Review'',''INSERT''),(''TRUST'',''Reference'',''INSERT''),(''TRUST'',''MutationReceipt'',''INSERT''),'
    ||'(''REPORT'',''Report'',''INSERT''),(''REPORT'',''MutationReceipt'',''INSERT''),'
    ||'(''MODERATION'',''ModerationAction'',''INSERT''),(''MODERATION'',''Report'',''UPDATE''),(''MODERATION'',''Listing'',''UPDATE''),(''MODERATION'',''User'',''UPDATE''),(''MODERATION'',''Session'',''UPDATE''),(''MODERATION'',''MutationReceipt'',''INSERT'')';

  -- (2) Effect recording so seal_write_v1 sees effects>0 for these relations.
  --     ReadWatermark has a composite key (user_id,conversation_id) and no
  --     single 'id', so it needs its own effect function keyed on user_id.
  EXECUTE pg_catalog.format('CREATE FUNCTION %I.read_watermark_effect_v1() RETURNS trigger LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $body$
DECLARE c %I.context;
BEGIN
 SELECT * INTO c FROM %I.context WHERE xid=pg_catalog.pg_current_xact_id() AND backend=pg_catalog.pg_backend_pid() AND login=session_user;
 IF FOUND AND c.phase=''READY'' THEN
  INSERT INTO %I.effect_row VALUES(c.xid,TG_TABLE_NAME,NEW.user_id) ON CONFLICT DO NOTHING;
  UPDATE %I.context SET effects=effects+1 WHERE xid=c.xid;
 END IF;
 RETURN NULL;
END $body$;', g, g, g, g, g);
  EXECUTE 'REVOKE ALL ON FUNCTION '||g||'.read_watermark_effect_v1() FROM PUBLIC';
  FOREACH base IN ARRAY ARRAY['Conversation','Message','ReadWatermark','Review','Reference','Report','ModerationAction'] LOOP
    IF base='ReadWatermark' THEN
      EXECUTE pg_catalog.format('CREATE TRIGGER guard_effect AFTER INSERT OR UPDATE OR DELETE ON %s.%I FOR EACH ROW EXECUTE FUNCTION %s.read_watermark_effect_v1()', a, base, g);
    ELSE
      EXECUTE pg_catalog.format('CREATE TRIGGER guard_effect AFTER INSERT OR UPDATE OR DELETE ON %s.%I FOR EACH ROW EXECUTE FUNCTION %s.effect_v1()', a, base, g);
    END IF;
  END LOOP;

  -- (3) enter_message_v1: buyer enquiry / participant send / participant read.
  --     Locks the complete sorted User pair, then derives the conversation
  --     (enquiry: listing -> seller/variant; send/read: conversation -> parties).
  EXECUTE pg_catalog.replace(pg_catalog.replace(pg_catalog.replace($fn$
CREATE FUNCTION @a@.enter_message_v1(cmd text, actor_id uuid, session_id uuid, listing_id uuid, conversation_id uuid, delivery_key text, request_hash text, receipt_id uuid) RETURNS uuid LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $body$
#variable_conflict use_variable
DECLARE seller uuid; buyer_id uuid; variant_id uuid; listing uuid; uid uuid; disabled timestamptz; pid uuid; recipe_name text;
BEGIN
 IF pg_catalog.current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION USING ERRCODE='0A000',MESSAGE='unsupported transaction isolation'; END IF;
 IF EXISTS(SELECT 1 FROM @g@.context WHERE xid=pg_catalog.pg_current_xact_id()) OR EXISTS(SELECT 1 FROM @j@.context WHERE xid=pg_catalog.pg_current_xact_id()) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='mutation reentry denied'; END IF;
 SELECT recipe INTO recipe_name FROM @g@.command WHERE login=session_user AND command=cmd AND revision=1;
 IF NOT FOUND OR recipe_name<>'MESSAGE' OR actor_id IS NULL OR receipt_id IS NULL OR delivery_key IS NULL OR octet_length(delivery_key) NOT BETWEEN 1 AND 128 OR request_hash IS NULL OR request_hash !~ '^[0-9a-f]{64}$' THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='mutation command denied'; END IF;
 IF cmd='MessageEnquire.v1' THEN
  IF listing_id IS NULL OR conversation_id IS NOT NULL THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='mutation command denied'; END IF;
  SELECT l.seller_id,l.variant_id INTO seller,variant_id FROM @a@."Listing" l WHERE l.id=listing_id AND l.status='ACTIVE';
  IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='NOT_FOUND'; END IF;
  IF actor_id=seller THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='FORBIDDEN'; END IF;
  buyer_id:=actor_id; listing:=listing_id;
 ELSE
  IF conversation_id IS NULL THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='mutation command denied'; END IF;
  SELECT c.seller_id,c.buyer_id,c.listing_id,l.variant_id INTO seller,buyer_id,listing,variant_id FROM @a@."Conversation" c JOIN @a@."Listing" l ON l.id=c.listing_id WHERE c.id=conversation_id;
  IF NOT FOUND OR actor_id NOT IN (seller,buyer_id) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='NOT_FOUND'; END IF;
 END IF;
 IF seller=buyer_id THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='FORBIDDEN'; END IF;
 FOR uid IN SELECT id FROM @a@."User" WHERE id IN (seller,buyer_id) ORDER BY id FOR UPDATE LOOP
  SELECT disabled_at INTO disabled FROM @a@."User" WHERE id=uid;
  IF disabled IS NOT NULL THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='FORBIDDEN'; END IF;
 END LOOP;
 IF NOT EXISTS(SELECT 1 FROM @a@."User" WHERE id=seller) OR NOT EXISTS(SELECT 1 FROM @a@."User" WHERE id=buyer_id)
  OR NOT EXISTS(SELECT 1 FROM @a@."Session" WHERE id=session_id AND user_id=actor_id AND revoked_at IS NULL AND expires_at>pg_catalog.clock_timestamp()) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='FORBIDDEN'; END IF;
 SELECT id INTO pid FROM @a@."MutationPrincipal" WHERE user_id=actor_id AND kind='USER';
 IF pid IS NULL THEN pid:=pg_catalog.gen_random_uuid(); END IF;
 SET CONSTRAINTS @g@.guard_lifecycle DEFERRED;
 INSERT INTO @g@.context(xid,backend,login,command,recipe,phase,actor,owner_id,variant,principal,client_key,payload_hash,proposed_receipt,target,buyer,listing)
 VALUES(pg_catalog.pg_current_xact_id(),pg_catalog.pg_backend_pid(),session_user,cmd,'MESSAGE','AUTH_LOCKED',actor_id,seller,variant_id,pid,delivery_key,request_hash,receipt_id,conversation_id,buyer_id,listing);
 INSERT INTO @g@.member_user SELECT pg_catalog.pg_current_xact_id(),id FROM @a@."User" WHERE id IN (seller,buyer_id);
 IF NOT EXISTS(SELECT 1 FROM @a@."MutationPrincipal" WHERE id=pid) THEN
  INSERT INTO @g@.ticket VALUES(pg_catalog.pg_current_xact_id(),'MutationPrincipal','INSERT',pg_catalog.jsonb_build_object('id',pid,'kind','USER','user_id',actor_id,'service_name',NULL));
  INSERT INTO @a@."MutationPrincipal"(id,kind,user_id) VALUES(pid,'USER',actor_id);
  DELETE FROM @g@.ticket WHERE xid=pg_catalog.pg_current_xact_id();
 END IF;
 PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(pid::text||':'||cmd||':'||delivery_key,1));
 RETURN pid;
END $body$;
$fn$,'@a@',a),'@g@',g),'@j@',j);
  EXECUTE 'REVOKE ALL ON FUNCTION '||a||'.enter_message_v1(text,uuid,uuid,uuid,uuid,text,text,uuid) FROM PUBLIC';

  -- (4) enter_trust_v1: review (completed participant) or reference (non-self).
  EXECUTE pg_catalog.replace(pg_catalog.replace(pg_catalog.replace($fn$
CREATE FUNCTION @a@.enter_trust_v1(cmd text, actor_id uuid, session_id uuid, target_id uuid, delivery_key text, request_hash text, receipt_id uuid) RETURNS uuid LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $body$
#variable_conflict use_variable
DECLARE seller uuid; buyer_id uuid; variant_id uuid; uid uuid; disabled timestamptz; pid uuid; recipe_name text; rstatus text;
BEGIN
 IF pg_catalog.current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION USING ERRCODE='0A000',MESSAGE='unsupported transaction isolation'; END IF;
 IF EXISTS(SELECT 1 FROM @g@.context WHERE xid=pg_catalog.pg_current_xact_id()) OR EXISTS(SELECT 1 FROM @j@.context WHERE xid=pg_catalog.pg_current_xact_id()) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='mutation reentry denied'; END IF;
 SELECT recipe INTO recipe_name FROM @g@.command WHERE login=session_user AND command=cmd AND revision=1;
 IF NOT FOUND OR recipe_name<>'TRUST' OR actor_id IS NULL OR target_id IS NULL OR receipt_id IS NULL OR delivery_key IS NULL OR octet_length(delivery_key) NOT BETWEEN 1 AND 128 OR request_hash IS NULL OR request_hash !~ '^[0-9a-f]{64}$' THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='mutation command denied'; END IF;
 IF cmd='ReviewCreate.v1' THEN
  SELECT r.seller_id,r.buyer_id,r.variant_id,r.status INTO seller,buyer_id,variant_id,rstatus FROM @a@."Reservation" r WHERE r.id=target_id;
  IF NOT FOUND OR rstatus<>'COMPLETED' OR actor_id NOT IN (seller,buyer_id) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='FORBIDDEN'; END IF;
 ELSE
  IF actor_id=target_id THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='FORBIDDEN'; END IF;
  seller:=actor_id; buyer_id:=target_id; variant_id:=NULL;
 END IF;
 FOR uid IN SELECT id FROM @a@."User" WHERE id IN (seller,buyer_id) ORDER BY id FOR UPDATE LOOP
  SELECT disabled_at INTO disabled FROM @a@."User" WHERE id=uid;
  IF disabled IS NOT NULL THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='FORBIDDEN'; END IF;
 END LOOP;
 IF NOT EXISTS(SELECT 1 FROM @a@."Session" WHERE id=session_id AND user_id=actor_id AND revoked_at IS NULL AND expires_at>pg_catalog.clock_timestamp()) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='FORBIDDEN'; END IF;
 SELECT id INTO pid FROM @a@."MutationPrincipal" WHERE user_id=actor_id AND kind='USER';
 IF pid IS NULL THEN pid:=pg_catalog.gen_random_uuid(); END IF;
 SET CONSTRAINTS @g@.guard_lifecycle DEFERRED;
 INSERT INTO @g@.context(xid,backend,login,command,recipe,phase,actor,owner_id,variant,principal,client_key,payload_hash,proposed_receipt,target,buyer)
 VALUES(pg_catalog.pg_current_xact_id(),pg_catalog.pg_backend_pid(),session_user,cmd,'TRUST','AUTH_LOCKED',actor_id,seller,variant_id,pid,delivery_key,request_hash,receipt_id,target_id,buyer_id);
 INSERT INTO @g@.member_user SELECT pg_catalog.pg_current_xact_id(),id FROM @a@."User" WHERE id IN (seller,buyer_id);
 IF NOT EXISTS(SELECT 1 FROM @a@."MutationPrincipal" WHERE id=pid) THEN
  INSERT INTO @g@.ticket VALUES(pg_catalog.pg_current_xact_id(),'MutationPrincipal','INSERT',pg_catalog.jsonb_build_object('id',pid,'kind','USER','user_id',actor_id,'service_name',NULL));
  INSERT INTO @a@."MutationPrincipal"(id,kind,user_id) VALUES(pid,'USER',actor_id);
  DELETE FROM @g@.ticket WHERE xid=pg_catalog.pg_current_xact_id();
 END IF;
 PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(pid::text||':'||cmd||':'||delivery_key,1));
 RETURN pid;
END $body$;
$fn$,'@a@',a),'@g@',g),'@j@',j);
  EXECUTE 'REVOKE ALL ON FUNCTION '||a||'.enter_trust_v1(text,uuid,uuid,uuid,text,text,uuid) FROM PUBLIC';

  -- (5) enter_report_v1: any authenticated enabled user reports a target.
  EXECUTE pg_catalog.replace(pg_catalog.replace(pg_catalog.replace($fn$
CREATE FUNCTION @a@.enter_report_v1(cmd text, actor_id uuid, session_id uuid, delivery_key text, request_hash text, receipt_id uuid) RETURNS uuid LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $body$
DECLARE pid uuid; disabled timestamptz; recipe_name text;
BEGIN
 IF pg_catalog.current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION USING ERRCODE='0A000',MESSAGE='unsupported transaction isolation'; END IF;
 IF EXISTS(SELECT 1 FROM @g@.context WHERE xid=pg_catalog.pg_current_xact_id()) OR EXISTS(SELECT 1 FROM @j@.context WHERE xid=pg_catalog.pg_current_xact_id()) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='mutation reentry denied'; END IF;
 SELECT recipe INTO recipe_name FROM @g@.command WHERE login=session_user AND command=cmd AND revision=1;
 IF NOT FOUND OR recipe_name<>'REPORT' OR actor_id IS NULL OR receipt_id IS NULL OR delivery_key IS NULL OR octet_length(delivery_key) NOT BETWEEN 1 AND 128 OR request_hash IS NULL OR request_hash !~ '^[0-9a-f]{64}$' THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='mutation command denied'; END IF;
 SELECT disabled_at INTO disabled FROM @a@."User" WHERE id=actor_id FOR UPDATE;
 IF NOT FOUND OR disabled IS NOT NULL OR NOT EXISTS(SELECT 1 FROM @a@."Session" WHERE id=session_id AND user_id=actor_id AND revoked_at IS NULL AND expires_at>pg_catalog.clock_timestamp()) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='FORBIDDEN'; END IF;
 SELECT id INTO pid FROM @a@."MutationPrincipal" WHERE user_id=actor_id AND kind='USER';
 IF pid IS NULL THEN pid:=pg_catalog.gen_random_uuid(); END IF;
 SET CONSTRAINTS @g@.guard_lifecycle DEFERRED;
 INSERT INTO @g@.context(xid,backend,login,command,recipe,phase,actor,owner_id,principal,client_key,payload_hash,proposed_receipt)
 VALUES(pg_catalog.pg_current_xact_id(),pg_catalog.pg_backend_pid(),session_user,cmd,'REPORT','AUTH_LOCKED',actor_id,actor_id,pid,delivery_key,request_hash,receipt_id);
 INSERT INTO @g@.member_user VALUES(pg_catalog.pg_current_xact_id(),actor_id);
 IF NOT EXISTS(SELECT 1 FROM @a@."MutationPrincipal" WHERE id=pid) THEN
  INSERT INTO @g@.ticket VALUES(pg_catalog.pg_current_xact_id(),'MutationPrincipal','INSERT',pg_catalog.jsonb_build_object('id',pid,'kind','USER','user_id',actor_id,'service_name',NULL));
  INSERT INTO @a@."MutationPrincipal"(id,kind,user_id) VALUES(pid,'USER',actor_id);
  DELETE FROM @g@.ticket WHERE xid=pg_catalog.pg_current_xact_id();
 END IF;
 PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(pid::text||':'||cmd||':'||delivery_key,1));
 RETURN pid;
END $body$;
$fn$,'@a@',a),'@g@',g),'@j@',j);
  EXECUTE 'REVOKE ALL ON FUNCTION '||a||'.enter_report_v1(text,uuid,uuid,text,text,uuid) FROM PUBLIC';

  -- (6) enter_moderation_v1: operator acts on a reported object. Report-scoped:
  --     never browses a thread or finance; only the reported target is touched.
  EXECUTE pg_catalog.replace(pg_catalog.replace(pg_catalog.replace($fn$
CREATE FUNCTION @a@.enter_moderation_v1(cmd text, actor_id uuid, session_id uuid, report_id uuid, delivery_key text, request_hash text, receipt_id uuid) RETURNS uuid LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $body$
#variable_conflict use_variable
DECLARE pid uuid; disabled timestamptz; recipe_name text; is_op boolean; rstatus text; target_kind text;
BEGIN
 IF pg_catalog.current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION USING ERRCODE='0A000',MESSAGE='unsupported transaction isolation'; END IF;
 IF EXISTS(SELECT 1 FROM @g@.context WHERE xid=pg_catalog.pg_current_xact_id()) OR EXISTS(SELECT 1 FROM @j@.context WHERE xid=pg_catalog.pg_current_xact_id()) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='mutation reentry denied'; END IF;
 SELECT recipe INTO recipe_name FROM @g@.command WHERE login=session_user AND command=cmd AND revision=1;
 IF NOT FOUND OR recipe_name<>'MODERATION' OR actor_id IS NULL OR report_id IS NULL OR receipt_id IS NULL OR delivery_key IS NULL OR octet_length(delivery_key) NOT BETWEEN 1 AND 128 OR request_hash IS NULL OR request_hash !~ '^[0-9a-f]{64}$' THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='mutation command denied'; END IF;
 SELECT disabled_at,operator INTO disabled,is_op FROM @a@."User" WHERE id=actor_id FOR UPDATE;
 IF NOT FOUND OR disabled IS NOT NULL OR is_op IS NOT TRUE OR NOT EXISTS(SELECT 1 FROM @a@."Session" WHERE id=session_id AND user_id=actor_id AND revoked_at IS NULL AND expires_at>pg_catalog.clock_timestamp()) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='FORBIDDEN'; END IF;
 SELECT r.status,r.target_kind INTO rstatus,target_kind FROM @a@."Report" r WHERE r.id=report_id;
 IF NOT FOUND OR rstatus<>'OPEN' THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='NOT_FOUND'; END IF;
 IF target_kind='LISTING' THEN
  PERFORM 1 FROM @a@."Listing" l WHERE l.id=(SELECT target_id FROM @a@."Report" WHERE id=report_id) FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='NOT_FOUND'; END IF;
 ELSIF target_kind='USER' THEN
  PERFORM 1 FROM @a@."User" u WHERE u.id=(SELECT target_id FROM @a@."Report" WHERE id=report_id) FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='NOT_FOUND'; END IF;
 END IF;
 SELECT id INTO pid FROM @a@."MutationPrincipal" WHERE user_id=actor_id AND kind='USER';
 IF pid IS NULL THEN pid:=pg_catalog.gen_random_uuid(); END IF;
 SET CONSTRAINTS @g@.guard_lifecycle DEFERRED;
 INSERT INTO @g@.context(xid,backend,login,command,recipe,phase,actor,owner_id,principal,client_key,payload_hash,proposed_receipt,target)
 VALUES(pg_catalog.pg_current_xact_id(),pg_catalog.pg_backend_pid(),session_user,cmd,'MODERATION','AUTH_LOCKED',actor_id,actor_id,pid,delivery_key,request_hash,receipt_id,report_id);
 INSERT INTO @g@.member_user VALUES(pg_catalog.pg_current_xact_id(),actor_id);
 IF NOT EXISTS(SELECT 1 FROM @a@."MutationPrincipal" WHERE id=pid) THEN
  INSERT INTO @g@.ticket VALUES(pg_catalog.pg_current_xact_id(),'MutationPrincipal','INSERT',pg_catalog.jsonb_build_object('id',pid,'kind','USER','user_id',actor_id,'service_name',NULL));
  INSERT INTO @a@."MutationPrincipal"(id,kind,user_id) VALUES(pid,'USER',actor_id);
  DELETE FROM @g@.ticket WHERE xid=pg_catalog.pg_current_xact_id();
 END IF;
 PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(pid::text||':'||cmd||':'||delivery_key,1));
 RETURN pid;
END $body$;
$fn$,'@a@',a),'@g@',g),'@j@',j);
  EXECUTE 'REVOKE ALL ON FUNCTION '||a||'.enter_moderation_v1(text,uuid,uuid,uuid,text,text,uuid) FROM PUBLIC';

  -- (7) prepare_social_v1: re-check drift after the User locks; no stock scope.
  EXECUTE pg_catalog.replace(pg_catalog.replace(pg_catalog.replace($fn$
CREATE FUNCTION @a@.prepare_social_v1() RETURNS void LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $body$
DECLARE c @g@.context;
BEGIN
 IF pg_catalog.current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION USING ERRCODE='0A000',MESSAGE='unsupported transaction isolation'; END IF;
 SELECT * INTO c FROM @g@.context WHERE xid=pg_catalog.pg_current_xact_id() AND backend=pg_catalog.pg_backend_pid() AND login=session_user AND phase='AUTH_LOCKED' AND recipe IN ('MESSAGE','TRUST','REPORT','MODERATION');
 IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='social phase denied'; END IF;
 IF EXISTS(SELECT 1 FROM @a@."MutationReceipt" WHERE principal_id=c.principal AND command=c.command AND client_key=c.client_key) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='receipt recovery required'; END IF;
 IF c.recipe='MESSAGE' THEN
  IF c.command='MessageEnquire.v1' THEN
   IF NOT EXISTS(SELECT 1 FROM @a@."Listing" l WHERE l.id=c.listing AND l.seller_id=c.owner_id AND l.variant_id=c.variant AND l.status='ACTIVE') THEN RAISE EXCEPTION USING ERRCODE='40001',MESSAGE='LOCK_PLAN_CHANGED'; END IF;
  ELSE
   IF NOT EXISTS(SELECT 1 FROM @a@."Conversation" c2 JOIN @a@."Listing" l ON l.id=c2.listing_id WHERE c2.id=c.target AND c2.seller_id=c.owner_id AND c2.buyer_id=c.buyer AND c2.listing_id=c.listing AND l.variant_id=c.variant) THEN RAISE EXCEPTION USING ERRCODE='40001',MESSAGE='LOCK_PLAN_CHANGED'; END IF;
  END IF;
 ELSIF c.recipe='TRUST' AND c.command='ReviewCreate.v1' THEN
  IF NOT EXISTS(SELECT 1 FROM @a@."Reservation" r WHERE r.id=c.target AND r.seller_id=c.owner_id AND r.buyer_id=c.buyer AND r.status='COMPLETED') THEN RAISE EXCEPTION USING ERRCODE='40001',MESSAGE='LOCK_PLAN_CHANGED'; END IF;
 ELSIF c.recipe='MODERATION' THEN
  IF NOT EXISTS(SELECT 1 FROM @a@."Report" r WHERE r.id=c.target AND r.status='OPEN') THEN RAISE EXCEPTION USING ERRCODE='40001',MESSAGE='LOCK_PLAN_CHANGED'; END IF;
 END IF;
 UPDATE @g@.context SET phase='READY' WHERE xid=c.xid;
END $body$;
$fn$,'@a@',a),'@g@',g),'@j@',j);
  EXECUTE 'REVOKE ALL ON FUNCTION '||a||'.prepare_social_v1() FROM PUBLIC';

  -- (8) seal functions.
  EXECUTE pg_catalog.replace(pg_catalog.replace(pg_catalog.replace($fn$
CREATE FUNCTION @a@.seal_message_v1(receipt_id uuid) RETURNS void LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $body$
DECLARE c @g@.context;
BEGIN
 SELECT * INTO c FROM @g@.context WHERE xid=pg_catalog.pg_current_xact_id() AND backend=pg_catalog.pg_backend_pid() AND login=session_user AND phase='READY' AND recipe='MESSAGE';
 IF NOT FOUND OR c.fresh_receipt IS DISTINCT FROM receipt_id OR c.proposed_receipt IS DISTINCT FROM receipt_id THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='fresh message receipt required'; END IF;
 IF c.command='MessageEnquire.v1' THEN
  IF NOT EXISTS(SELECT 1 FROM @a@."MutationReceipt" m JOIN @a@."Conversation" co ON co.id=m.resource_id WHERE m.id=receipt_id AND m.resource_kind='Conversation' AND m.resource_id=receipt_id AND m.outcome='ACCEPTED' AND co.listing_id=c.listing AND co.seller_id=c.owner_id AND co.buyer_id=c.buyer)
   OR NOT EXISTS(SELECT 1 FROM @g@.effect_row WHERE xid=c.xid AND relation_name='Conversation' AND id=receipt_id)
   OR NOT EXISTS(SELECT 1 FROM @a@."Message" WHERE conversation_id=receipt_id AND kind='SYSTEM' AND sender_id IS NULL)
   OR NOT EXISTS(SELECT 1 FROM @a@."ReadWatermark" WHERE conversation_id=receipt_id AND user_id=c.buyer) THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='message truth mismatch'; END IF;
 ELSIF c.command='MessageSend.v1' THEN
  IF NOT EXISTS(SELECT 1 FROM @a@."MutationReceipt" WHERE id=receipt_id AND resource_kind='Message' AND resource_id=receipt_id AND outcome='ACCEPTED')
   OR NOT EXISTS(SELECT 1 FROM @g@.effect_row WHERE xid=c.xid AND relation_name='Message' AND id=receipt_id)
   OR NOT EXISTS(SELECT 1 FROM @a@."Message" WHERE id=receipt_id AND conversation_id=c.target) THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='message truth mismatch'; END IF;
 ELSE
  IF NOT EXISTS(SELECT 1 FROM @a@."MutationReceipt" WHERE id=receipt_id AND resource_kind='ReadWatermark' AND outcome='ACCEPTED')
   OR NOT EXISTS(SELECT 1 FROM @g@.effect_row WHERE xid=c.xid AND relation_name='ReadWatermark' AND id=c.actor)
   OR NOT EXISTS(SELECT 1 FROM @a@."ReadWatermark" WHERE conversation_id=c.target AND user_id=c.actor) THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='message truth mismatch'; END IF;
 END IF;
 UPDATE @g@.context SET phase='SEALED' WHERE xid=c.xid;
 SET CONSTRAINTS ALL IMMEDIATE;
END $body$;
$fn$,'@a@',a),'@g@',g),'@j@',j);
  EXECUTE pg_catalog.replace(pg_catalog.replace(pg_catalog.replace($fn$
CREATE FUNCTION @a@.seal_trust_v1(receipt_id uuid) RETURNS void LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $body$
DECLARE c @g@.context;
BEGIN
 SELECT * INTO c FROM @g@.context WHERE xid=pg_catalog.pg_current_xact_id() AND backend=pg_catalog.pg_backend_pid() AND login=session_user AND phase='READY' AND recipe='TRUST';
 IF NOT FOUND OR c.fresh_receipt IS DISTINCT FROM receipt_id OR c.proposed_receipt IS DISTINCT FROM receipt_id THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='fresh trust receipt required'; END IF;
 IF c.command='ReviewCreate.v1' THEN
  IF NOT EXISTS(SELECT 1 FROM @a@."MutationReceipt" WHERE id=receipt_id AND resource_kind='Review' AND resource_id=receipt_id AND outcome='ACCEPTED')
   OR NOT EXISTS(SELECT 1 FROM @g@.effect_row WHERE xid=c.xid AND relation_name='Review' AND id=receipt_id)
   OR NOT EXISTS(SELECT 1 FROM @a@."Review" WHERE id=receipt_id AND reservation_id=c.target AND reviewer_id=c.actor) THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='trust truth mismatch'; END IF;
 ELSE
  IF NOT EXISTS(SELECT 1 FROM @a@."MutationReceipt" WHERE id=receipt_id AND resource_kind='Reference' AND resource_id=receipt_id AND outcome='ACCEPTED')
   OR NOT EXISTS(SELECT 1 FROM @g@.effect_row WHERE xid=c.xid AND relation_name='Reference' AND id=receipt_id)
   OR NOT EXISTS(SELECT 1 FROM @a@."Reference" WHERE id=receipt_id AND author_id=c.actor AND subject_id=c.target) THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='trust truth mismatch'; END IF;
 END IF;
 UPDATE @g@.context SET phase='SEALED' WHERE xid=c.xid;
 SET CONSTRAINTS ALL IMMEDIATE;
END $body$;
$fn$,'@a@',a),'@g@',g),'@j@',j);
  EXECUTE pg_catalog.replace(pg_catalog.replace(pg_catalog.replace($fn$
CREATE FUNCTION @a@.seal_report_v1(receipt_id uuid) RETURNS void LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $body$
DECLARE c @g@.context;
BEGIN
 SELECT * INTO c FROM @g@.context WHERE xid=pg_catalog.pg_current_xact_id() AND backend=pg_catalog.pg_backend_pid() AND login=session_user AND phase='READY' AND recipe='REPORT';
 IF NOT FOUND OR c.fresh_receipt IS DISTINCT FROM receipt_id OR c.proposed_receipt IS DISTINCT FROM receipt_id THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='fresh report receipt required'; END IF;
 IF NOT EXISTS(SELECT 1 FROM @a@."MutationReceipt" WHERE id=receipt_id AND resource_kind='Report' AND resource_id=receipt_id AND outcome='ACCEPTED')
  OR NOT EXISTS(SELECT 1 FROM @g@.effect_row WHERE xid=c.xid AND relation_name='Report' AND id=receipt_id)
  OR NOT EXISTS(SELECT 1 FROM @a@."Report" WHERE id=receipt_id AND reporter_id=c.actor AND status='OPEN') THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='report truth mismatch'; END IF;
 UPDATE @g@.context SET phase='SEALED' WHERE xid=c.xid;
 SET CONSTRAINTS ALL IMMEDIATE;
END $body$;
$fn$,'@a@',a),'@g@',g),'@j@',j);
  EXECUTE pg_catalog.replace(pg_catalog.replace(pg_catalog.replace($fn$
CREATE FUNCTION @a@.seal_moderation_v1(receipt_id uuid) RETURNS void LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $body$
DECLARE c @g@.context;
BEGIN
 SELECT * INTO c FROM @g@.context WHERE xid=pg_catalog.pg_current_xact_id() AND backend=pg_catalog.pg_backend_pid() AND login=session_user AND phase='READY' AND recipe='MODERATION';
 IF NOT FOUND OR c.fresh_receipt IS DISTINCT FROM receipt_id OR c.proposed_receipt IS DISTINCT FROM receipt_id THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='fresh moderation receipt required'; END IF;
 IF NOT EXISTS(SELECT 1 FROM @a@."MutationReceipt" WHERE id=receipt_id AND resource_kind='ModerationAction' AND resource_id=receipt_id AND outcome='ACCEPTED')
  OR NOT EXISTS(SELECT 1 FROM @g@.effect_row WHERE xid=c.xid AND relation_name='ModerationAction' AND id=receipt_id)
  OR NOT EXISTS(SELECT 1 FROM @a@."ModerationAction" WHERE id=receipt_id AND report_id=c.target AND operator_id=c.actor)
  OR NOT EXISTS(SELECT 1 FROM @a@."Report" WHERE id=c.target AND status='RESOLVED') THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='moderation truth mismatch'; END IF;
 UPDATE @g@.context SET phase='SEALED' WHERE xid=c.xid;
 SET CONSTRAINTS ALL IMMEDIATE;
END $body$;
$fn$,'@a@',a),'@g@',g),'@j@',j);
  EXECUTE 'REVOKE EXECUTE ON FUNCTION '||a||'.seal_message_v1(uuid),'||a||'.seal_trust_v1(uuid),'||a||'.seal_report_v1(uuid),'||a||'.seal_moderation_v1(uuid) FROM PUBLIC';

  -- (9) Compose the four recipe branches into the frozen immediate domain gate.
  SELECT pg_catalog.pg_get_functiondef(p.oid), pg_catalog.pg_get_userbyid(p.proowner)
    INTO STRICT base, owner_name
    FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname=current_schema()||'_guard' AND p.proname='admit_v1' AND p.pronargs=0;
  IF pg_catalog.strpos(base,' IF c.phase<>''READY''')=0 THEN RAISE EXCEPTION '021 admit source mismatch'; END IF;
  extra := 'IF c.recipe IN (''MESSAGE'',''TRUST'',''REPORT'',''MODERATION'') AND c.phase=''READY'' THEN
 IF NOT EXISTS(SELECT 1 FROM '||g||'.command WHERE login=session_user AND command=c.command AND recipe=c.recipe AND revision=1) OR NOT EXISTS(SELECT 1 FROM '||g||'.permission WHERE recipe=c.recipe AND relation_name=TG_TABLE_NAME AND operation=TG_OP) THEN RAISE EXCEPTION USING ERRCODE=''42501'',MESSAGE=''social admission denied''; END IF;
 IF c.recipe=''MESSAGE'' THEN
  IF TG_TABLE_NAME=''Conversation'' AND TG_OP=''INSERT'' THEN
   IF NOT (NEW.id=c.proposed_receipt AND NEW.listing_id=c.listing AND NEW.seller_id=c.owner_id AND NEW.buyer_id=c.buyer AND c.target IS NULL) THEN RAISE EXCEPTION USING ERRCODE=''42501'',MESSAGE=''message scope denied''; END IF;
  ELSIF TG_TABLE_NAME=''Message'' AND TG_OP=''INSERT'' THEN
   IF NOT ((NEW.kind=''TEXT'' AND NEW.sender_id=c.actor AND NEW.id=c.proposed_receipt AND NEW.conversation_id=c.target)
        OR (NEW.kind=''SYSTEM'' AND NEW.sender_id IS NULL AND NEW.id=pg_catalog.md5(c.proposed_receipt::text||''sys'')::uuid AND NEW.conversation_id=c.proposed_receipt AND c.target IS NULL)) THEN RAISE EXCEPTION USING ERRCODE=''42501'',MESSAGE=''message scope denied''; END IF;
  ELSIF TG_TABLE_NAME=''ReadWatermark'' AND TG_OP IN (''INSERT'',''UPDATE'') THEN
   IF NOT (NEW.user_id=c.actor AND NEW.conversation_id=coalesce(c.target,c.proposed_receipt)) THEN RAISE EXCEPTION USING ERRCODE=''42501'',MESSAGE=''message scope denied''; END IF;
  ELSIF TG_TABLE_NAME=''MutationReceipt'' AND TG_OP=''INSERT'' THEN
   IF NOT (c.fresh_receipt IS NULL AND NEW.id=c.proposed_receipt AND NEW.principal_id=c.principal AND NEW.command=c.command AND NEW.client_key=c.client_key AND NEW.payload_hash=c.payload_hash) THEN RAISE EXCEPTION USING ERRCODE=''42501'',MESSAGE=''message scope denied''; END IF;
  ELSE RAISE EXCEPTION USING ERRCODE=''42501'',MESSAGE=''message scope denied''; END IF;
 ELSIF c.recipe=''TRUST'' THEN
  IF TG_TABLE_NAME=''Review'' AND TG_OP=''INSERT'' THEN
   IF NOT (NEW.id=c.proposed_receipt AND NEW.reservation_id=c.target AND NEW.reviewer_id=c.actor AND NEW.rating BETWEEN 1 AND 5) THEN RAISE EXCEPTION USING ERRCODE=''42501'',MESSAGE=''trust scope denied''; END IF;
  ELSIF TG_TABLE_NAME=''Reference'' AND TG_OP=''INSERT'' THEN
   IF NOT (NEW.id=c.proposed_receipt AND NEW.author_id=c.actor AND NEW.subject_id=c.target AND c.actor<>c.target) THEN RAISE EXCEPTION USING ERRCODE=''42501'',MESSAGE=''trust scope denied''; END IF;
  ELSIF TG_TABLE_NAME=''MutationReceipt'' AND TG_OP=''INSERT'' THEN
   IF NOT (c.fresh_receipt IS NULL AND NEW.id=c.proposed_receipt AND NEW.principal_id=c.principal AND NEW.command=c.command AND NEW.client_key=c.client_key AND NEW.payload_hash=c.payload_hash) THEN RAISE EXCEPTION USING ERRCODE=''42501'',MESSAGE=''trust scope denied''; END IF;
  ELSE RAISE EXCEPTION USING ERRCODE=''42501'',MESSAGE=''trust scope denied''; END IF;
 ELSIF c.recipe=''REPORT'' THEN
  IF TG_TABLE_NAME=''Report'' AND TG_OP=''INSERT'' THEN
   IF NOT (NEW.id=c.proposed_receipt AND NEW.reporter_id=c.actor AND NEW.target_kind IN (''LISTING'',''USER'',''MESSAGE'') AND NEW.status=''OPEN'') THEN RAISE EXCEPTION USING ERRCODE=''42501'',MESSAGE=''report scope denied''; END IF;
  ELSIF TG_TABLE_NAME=''MutationReceipt'' AND TG_OP=''INSERT'' THEN
   IF NOT (c.fresh_receipt IS NULL AND NEW.id=c.proposed_receipt AND NEW.principal_id=c.principal AND NEW.command=c.command AND NEW.client_key=c.client_key AND NEW.payload_hash=c.payload_hash) THEN RAISE EXCEPTION USING ERRCODE=''42501'',MESSAGE=''report scope denied''; END IF;
  ELSE RAISE EXCEPTION USING ERRCODE=''42501'',MESSAGE=''report scope denied''; END IF;
 ELSIF c.recipe=''MODERATION'' THEN
  IF TG_TABLE_NAME=''ModerationAction'' AND TG_OP=''INSERT'' THEN
   IF NOT (NEW.id=c.proposed_receipt AND NEW.report_id=c.target AND NEW.operator_id=c.actor) THEN RAISE EXCEPTION USING ERRCODE=''42501'',MESSAGE=''moderation scope denied''; END IF;
  ELSIF TG_TABLE_NAME=''Report'' AND TG_OP=''UPDATE'' THEN
   IF NOT (NEW.id=OLD.id AND NEW.id=c.target AND OLD.status=''OPEN'' AND NEW.status=''RESOLVED'' AND NEW.reporter_id=OLD.reporter_id AND NEW.target_kind=OLD.target_kind AND NEW.target_id=OLD.target_id AND NEW.reason=OLD.reason) THEN RAISE EXCEPTION USING ERRCODE=''42501'',MESSAGE=''moderation scope denied''; END IF;
  ELSIF TG_TABLE_NAME=''Listing'' AND TG_OP=''UPDATE'' THEN
   IF NOT (NEW.id=OLD.id AND NEW.id=(SELECT r.target_id FROM '||a||'."Report" r WHERE r.id=c.target AND r.target_kind=''LISTING'') AND OLD.status=''ACTIVE'' AND NEW.status=''CLOSED'' AND NEW.seller_id=OLD.seller_id AND NEW.variant_id=OLD.variant_id AND NEW.condition=OLD.condition AND NEW.unit_price_cents=OLD.unit_price_cents) THEN RAISE EXCEPTION USING ERRCODE=''42501'',MESSAGE=''moderation scope denied''; END IF;
  ELSIF TG_TABLE_NAME=''MutationReceipt'' AND TG_OP=''INSERT'' THEN
   IF NOT (c.fresh_receipt IS NULL AND NEW.id=c.proposed_receipt AND NEW.principal_id=c.principal AND NEW.command=c.command AND NEW.client_key=c.client_key AND NEW.payload_hash=c.payload_hash) THEN RAISE EXCEPTION USING ERRCODE=''42501'',MESSAGE=''moderation scope denied''; END IF;
  ELSE RAISE EXCEPTION USING ERRCODE=''42501'',MESSAGE=''moderation scope denied''; END IF;
 END IF;
 RETURN NEW;
END IF;
';
  base := pg_catalog.replace(base,' IF c.phase<>''READY''', extra || ' IF c.phase<>''READY''');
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

  -- (10) Extend auth_admit_v1 so a MODERATION disable-user can UPDATE User /
  --       Session without weakening the password-only branches.
  SELECT pg_catalog.pg_get_functiondef(p.oid), pg_catalog.pg_get_userbyid(p.proowner)
    INTO STRICT base, owner_name
    FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname=current_schema()||'_guard' AND p.proname='auth_admit_v1' AND p.pronargs=0;
  IF pg_catalog.strpos(base,'MESSAGE=''auth admission denied'';')=0 THEN RAISE EXCEPTION '021 auth admit source mismatch'; END IF;
  extra := 'IF c.recipe=''MODERATION'' THEN
 IF c.phase<>''READY'' OR NOT EXISTS(SELECT 1 FROM '||g||'.member_user WHERE xid=c.xid AND id=c.actor)
  OR NOT EXISTS(SELECT 1 FROM '||g||'.permission WHERE recipe=c.recipe AND relation_name=TG_TABLE_NAME AND operation=TG_OP) THEN RAISE EXCEPTION USING ERRCODE=''42501'',MESSAGE=''moderation auth scope denied''; END IF;
 ok:=false;
 IF TG_TABLE_NAME=''User'' AND TG_OP=''UPDATE'' THEN
  ok:=NEW.id=OLD.id AND NEW.id=(SELECT r.target_id FROM '||a||'."Report" r WHERE r.id=c.target AND r.target_kind=''USER'') AND OLD.disabled_at IS NULL AND NEW.disabled_at IS NOT NULL
   AND NEW.operator IS NOT DISTINCT FROM OLD.operator AND NEW.auth_provider IS NOT DISTINCT FROM OLD.auth_provider
   AND NEW.email_norm IS NOT DISTINCT FROM OLD.email_norm AND NEW.google_sub IS NOT DISTINCT FROM OLD.google_sub
   AND NEW.password_hash IS NOT DISTINCT FROM OLD.password_hash AND NEW.created_at IS NOT DISTINCT FROM OLD.created_at;
 ELSIF TG_TABLE_NAME=''Session'' AND TG_OP=''UPDATE'' THEN
  ok:=NEW.id=OLD.id AND NEW.user_id=OLD.user_id AND NEW.user_id=(SELECT r.target_id FROM '||a||'."Report" r WHERE r.id=c.target AND r.target_kind=''USER'') AND OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL AND NEW.token_hash=OLD.token_hash AND NEW.expires_at=OLD.expires_at;
 END IF;
 IF NOT coalesce(ok,false) THEN RAISE EXCEPTION USING ERRCODE=''42501'',MESSAGE=''moderation auth scope denied''; END IF;
 row_id:=CASE WHEN TG_TABLE_NAME=''Session'' THEN (v->>''id'')::uuid ELSE (SELECT r.target_id FROM '||a||'."Report" r WHERE r.id=c.target AND r.target_kind=''USER'') END;
 INSERT INTO '||g||'.effect_row VALUES(c.xid,TG_TABLE_NAME,row_id) ON CONFLICT DO NOTHING;
 UPDATE '||g||'.context SET effects=effects+1 WHERE xid=c.xid;
 RETURN NEW;
END IF;
';
  base := pg_catalog.replace(base, 'RAISE EXCEPTION USING ERRCODE=''42501'',MESSAGE=''auth admission denied'';' || chr(10) || 'END $function$', extra || 'RAISE EXCEPTION USING ERRCODE=''42501'',MESSAGE=''auth admission denied'';' || chr(10) || 'END $function$');
  EXECUTE base;
  EXECUTE pg_catalog.format('ALTER FUNCTION %I.auth_admit_v1() OWNER TO %I', current_schema()||'_guard', owner_name);
  EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION %I.auth_admit_v1() FROM PUBLIC', current_schema()||'_guard');
  FOR grant_row IN
    SELECT pg_catalog.pg_get_userbyid(x.grantee) grantee, x.is_grantable
    FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
    CROSS JOIN LATERAL pg_catalog.aclexplode(p.proacl) x
    WHERE n.nspname=current_schema()||'_guard' AND p.proname='auth_admit_v1' AND x.grantee<>0 AND x.privilege_type='EXECUTE'
  LOOP
    EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION %I.auth_admit_v1() TO %I%s', current_schema()||'_guard', grant_row.grantee, CASE WHEN grant_row.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END);
  END LOOP;

  -- (11) Dispatch the four social seals in seal_write_v1 before the DEAL branch.
  SELECT pg_catalog.pg_get_functiondef(p.oid), pg_catalog.pg_get_userbyid(p.proowner)
    INTO STRICT base, owner_name
    FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname=current_schema() AND p.proname='seal_write_v1' AND p.pronargs=1;
  IF pg_catalog.strpos(base,' IF c.recipe=''DEAL'' THEN')=0 THEN RAISE EXCEPTION '021 seal source mismatch'; END IF;
  base := pg_catalog.replace(base,' IF c.recipe=''DEAL'' THEN',
    ' IF c.recipe=''MESSAGE'' THEN PERFORM '||a||'.seal_message_v1(receipt_id); RETURN; END IF;
 IF c.recipe=''TRUST'' THEN PERFORM '||a||'.seal_trust_v1(receipt_id); RETURN; END IF;
 IF c.recipe=''REPORT'' THEN PERFORM '||a||'.seal_report_v1(receipt_id); RETURN; END IF;
 IF c.recipe=''MODERATION'' THEN PERFORM '||a||'.seal_moderation_v1(receipt_id); RETURN; END IF;
 IF c.recipe=''DEAL'' THEN');
  EXECUTE base;
  EXECUTE pg_catalog.format('ALTER FUNCTION %I.seal_write_v1(uuid) OWNER TO %I', current_schema(), owner_name);
  EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION %I.seal_write_v1(uuid) FROM PUBLIC', current_schema());
  FOR grant_row IN
    SELECT pg_catalog.pg_get_userbyid(x.grantee) grantee, x.is_grantable
    FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
    CROSS JOIN LATERAL pg_catalog.aclexplode(p.proacl) x
    WHERE n.nspname=current_schema() AND p.proname='seal_write_v1' AND x.grantee<>0 AND x.privilege_type='EXECUTE'
  LOOP
    EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION %I.seal_write_v1(uuid) TO %I%s', current_schema(), grant_row.grantee, CASE WHEN grant_row.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END);
  END LOOP;

  -- (12) Dispatch the social prepare in prepare_write_v1 before the stock domain.
  SELECT pg_catalog.pg_get_functiondef(p.oid), pg_catalog.pg_get_userbyid(p.proowner)
    INTO STRICT base, owner_name
    FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname=current_schema() AND p.proname='prepare_write_v1' AND p.pronargs=0;
  IF pg_catalog.strpos(base,'prepare_deal_domain_v2()')=0 THEN RAISE EXCEPTION '021 prepare source mismatch'; END IF;
  base := pg_catalog.replace(base, ' PERFORM '||a||'.prepare_deal_domain_v2();',
    ' IF c.recipe IN (''MESSAGE'',''TRUST'',''REPORT'',''MODERATION'') THEN PERFORM '||a||'.prepare_social_v1(); RETURN; END IF;
 PERFORM '||a||'.prepare_deal_domain_v2();');
  EXECUTE base;
  EXECUTE pg_catalog.format('ALTER FUNCTION %I.prepare_write_v1() OWNER TO %I', current_schema(), owner_name);
  EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION %I.prepare_write_v1() FROM PUBLIC', current_schema());
  FOR grant_row IN
    SELECT pg_catalog.pg_get_userbyid(x.grantee) grantee, x.is_grantable
    FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
    CROSS JOIN LATERAL pg_catalog.aclexplode(p.proacl) x
    WHERE n.nspname=current_schema() AND p.proname='prepare_write_v1' AND x.grantee<>0 AND x.privilege_type='EXECUTE'
  LOOP
    EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION %I.prepare_write_v1() TO %I%s', current_schema(), grant_row.grantee, CASE WHEN grant_row.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END);
  END LOOP;
END $install$;
COMMIT;
