-- Closed writer-boundary-r2 core. No production commands or cluster roles are
-- enabled here. Provisioning must transfer ownership and install exact mappings
-- before enabling runtime writes. Every domain ingress is fail-closed meanwhile.
BEGIN;
DO $install$
DECLARE a text := pg_catalog.quote_ident(current_schema());
 g text := pg_catalog.quote_ident(current_schema() || '_guard');
 t text;
BEGIN
 EXECUTE 'CREATE SCHEMA ' || g;
 EXECUTE 'REVOKE ALL ON SCHEMA ' || g || ' FROM PUBLIC';
 EXECUTE pg_catalog.replace(pg_catalog.replace($ddl$
CREATE TABLE @g@.command (
 login name NOT NULL, command text NOT NULL, recipe text NOT NULL CHECK(recipe IN ('LISTING','ADJUSTMENT','OUTBOX')),
 revision integer NOT NULL CHECK(revision=1), PRIMARY KEY(login,command));
CREATE TABLE @g@.permission (recipe text NOT NULL, relation_name text NOT NULL, operation text NOT NULL CHECK(operation IN ('INSERT','UPDATE','DELETE')), PRIMARY KEY(recipe,relation_name,operation));
INSERT INTO @g@.permission VALUES
 ('LISTING','Listing','INSERT'),('LISTING','Listing','UPDATE'),('LISTING','StockVersion','UPDATE'),('LISTING','MutationReceipt','INSERT'),
 ('ADJUSTMENT','StockAdjustment','INSERT'),('ADJUSTMENT','Outbox','INSERT'),('ADJUSTMENT','MutationReceipt','INSERT'),('OUTBOX','Outbox','INSERT'),('OUTBOX','MutationReceipt','INSERT');
CREATE TABLE @g@.context (
 xid xid8 PRIMARY KEY, backend integer NOT NULL, login name NOT NULL,
 command text NOT NULL, recipe text NOT NULL, phase text NOT NULL CHECK(phase IN ('AUTH_LOCKED','STOCK_BOOTSTRAP','READY','SEALED','RECOVERED')),
 actor uuid NOT NULL, owner_id uuid NOT NULL, variant uuid NOT NULL, principal uuid NOT NULL,
 client_key text NOT NULL CHECK(octet_length(client_key) BETWEEN 1 AND 128), payload_hash text NOT NULL CHECK(payload_hash ~ '^[0-9a-f]{64}$'),
 proposed_receipt uuid NOT NULL, fresh_receipt uuid, recovered_receipt uuid,
 effects integer NOT NULL DEFAULT 0, initial_stock_version integer);
CREATE TABLE @g@.member_user (xid xid8 REFERENCES @g@.context ON DELETE RESTRICT, id uuid NOT NULL, PRIMARY KEY(xid,id));
CREATE TABLE @g@.member_stock (xid xid8 REFERENCES @g@.context ON DELETE RESTRICT, owner_id uuid NOT NULL, variant uuid NOT NULL, PRIMARY KEY(xid,owner_id,variant));
CREATE TABLE @g@.member_row (xid xid8 REFERENCES @g@.context ON DELETE RESTRICT, relation_name text NOT NULL, id uuid NOT NULL, PRIMARY KEY(xid,relation_name,id));
CREATE TABLE @g@.effect_row (xid xid8 REFERENCES @g@.context ON DELETE RESTRICT, relation_name text NOT NULL, id uuid NOT NULL, PRIMARY KEY(xid,relation_name,id));
CREATE TABLE @g@.ticket (xid xid8 REFERENCES @g@.context ON DELETE RESTRICT, relation_name text NOT NULL, operation text NOT NULL,
 tuple jsonb NOT NULL, PRIMARY KEY(xid,relation_name,operation));

CREATE FUNCTION @g@.lifecycle_v1() RETURNS trigger LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE c @g@.context; r @a@."MutationReceipt";
BEGIN
 SELECT * INTO c FROM @g@.context WHERE xid=NEW.xid;
 IF NOT FOUND OR c.backend<>pg_catalog.pg_backend_pid() OR c.login<>session_user
  OR EXISTS(SELECT 1 FROM @g@.ticket WHERE xid=c.xid) THEN
  RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='invalid mutation lifecycle';
 END IF;
 IF c.phase='SEALED' AND c.fresh_receipt IS NOT NULL THEN
  SELECT * INTO r FROM @a@."MutationReceipt" WHERE id=c.fresh_receipt;
 ELSIF c.phase='RECOVERED' AND c.recovered_receipt IS NOT NULL AND c.effects=0 AND c.fresh_receipt IS NULL THEN
  SELECT * INTO r FROM @a@."MutationReceipt" WHERE id=c.recovered_receipt;
 ELSE RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='unsealed mutation'; END IF;
 IF r.id IS NULL OR r.principal_id<>c.principal OR r.command<>c.command OR r.client_key<>c.client_key OR r.payload_hash<>c.payload_hash THEN
  RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='invalid mutation receipt';
 END IF;
 RETURN NULL;
END $fn$;
CREATE CONSTRAINT TRIGGER guard_lifecycle AFTER INSERT OR UPDATE ON @g@.context
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION @g@.lifecycle_v1();

CREATE FUNCTION @g@.admit_v1() RETURNS trigger LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE c @g@.context; v jsonb; o jsonb; item jsonb; admitted boolean; expected jsonb;
BEGIN
 IF pg_catalog.current_setting('transaction_isolation')<>'read committed' THEN
  RAISE EXCEPTION USING ERRCODE='0A000',MESSAGE='unsupported transaction isolation'; END IF;
 SELECT * INTO c FROM @g@.context WHERE xid=pg_catalog.pg_current_xact_id() AND backend=pg_catalog.pg_backend_pid() AND login=session_user;
 IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='mutation admission denied'; END IF;
 v := CASE WHEN TG_OP='DELETE' THEN NULL ELSE pg_catalog.to_jsonb(NEW) END;
 o := CASE WHEN TG_OP='INSERT' THEN NULL ELSE pg_catalog.to_jsonb(OLD) END;
 -- Exact one-use internal tickets. No owner/current_user/GUC exemption.
 IF TG_OP='INSERT' AND TG_TABLE_NAME='MutationPrincipal' AND c.phase='AUTH_LOCKED' THEN
  expected := pg_catalog.jsonb_build_object('id',c.principal,'kind','USER','user_id',c.actor,'service_name',NULL);
 ELSIF TG_OP='INSERT' AND TG_TABLE_NAME='StockVersion' AND c.phase='STOCK_BOOTSTRAP' THEN
  expected := pg_catalog.jsonb_build_object('user_id',c.owner_id,'variant_id',c.variant,'version',0);
 END IF;
 IF expected IS NOT NULL AND v=expected THEN
  DELETE FROM @g@.ticket WHERE xid=c.xid AND relation_name=TG_TABLE_NAME AND operation=TG_OP AND tuple=v;
  IF FOUND THEN RETURN NEW; END IF;
 END IF;
 IF c.phase<>'READY' OR NOT EXISTS(SELECT 1 FROM @g@.command WHERE login=session_user AND command=c.command AND recipe=c.recipe AND revision=1)
  OR NOT EXISTS(SELECT 1 FROM @g@.permission WHERE recipe=c.recipe AND relation_name=TG_TABLE_NAME AND operation=TG_OP) THEN
  RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='mutation admission denied'; END IF;
 admitted := false;
 IF TG_TABLE_NAME='MutationReceipt' AND TG_OP='INSERT' THEN
  admitted := c.fresh_receipt IS NULL AND NEW.id=c.proposed_receipt AND NEW.principal_id=c.principal
   AND NEW.command=c.command AND NEW.client_key=c.client_key AND NEW.payload_hash=c.payload_hash;
 ELSIF TG_TABLE_NAME='Listing' AND c.recipe='LISTING' THEN
  admitted := TG_OP IN ('INSERT','UPDATE','DELETE');
  FOR item IN SELECT x FROM pg_catalog.jsonb_array_elements(pg_catalog.jsonb_build_array(o,v)) x WHERE x<>'null'::jsonb LOOP
   IF (item->>'seller_id')::uuid<>c.owner_id OR (item->>'variant_id')::uuid<>c.variant
    OR NOT EXISTS(SELECT 1 FROM @g@.member_stock WHERE xid=c.xid AND owner_id=(item->>'seller_id')::uuid AND variant=(item->>'variant_id')::uuid)
    OR NOT ((item->>'id')::uuid=c.proposed_receipt OR EXISTS(SELECT 1 FROM @g@.member_row WHERE xid=c.xid AND relation_name='Listing' AND id=(item->>'id')::uuid)) THEN admitted := false; END IF;
  END LOOP;
  -- New row identity is predeclared and serialized by its parent stock, never arbitrary.
  IF TG_OP='INSERT' AND NEW.id<>c.proposed_receipt THEN admitted := false; END IF;
  IF TG_OP='UPDATE' AND (NEW.id<>OLD.id OR NEW.seller_id<>OLD.seller_id OR NEW.variant_id<>OLD.variant_id OR NEW.condition<>OLD.condition) THEN admitted := false; END IF;
 ELSIF TG_TABLE_NAME='StockVersion' AND TG_OP='UPDATE' AND c.recipe='LISTING' THEN
  admitted := NEW.user_id=c.owner_id AND NEW.variant_id=c.variant AND OLD.user_id=NEW.user_id AND OLD.variant_id=NEW.variant_id
   AND NEW.version=OLD.version+1 AND OLD.version=c.initial_stock_version
   AND EXISTS(SELECT 1 FROM @g@.member_stock WHERE xid=c.xid AND owner_id=NEW.user_id AND variant=NEW.variant_id);
 ELSIF TG_TABLE_NAME='StockAdjustment' AND TG_OP='INSERT' AND c.recipe='ADJUSTMENT' THEN
  admitted := NEW.id=c.proposed_receipt AND NEW.created_receipt_id=c.proposed_receipt AND NEW.user_id=c.owner_id AND NEW.actor_id=c.actor;
 ELSIF TG_TABLE_NAME='Outbox' AND TG_OP='INSERT' AND c.recipe IN ('ADJUSTMENT','OUTBOX') THEN
  admitted := NEW.id=c.proposed_receipt AND NEW.effect_id=c.proposed_receipt AND NEW.event_ordinal=0 AND NEW.status='PENDING' AND NEW.attempts=0
   AND NEW.effect_type='Fixture' AND NEW.event_type='Fixture' AND NEW.payload='{}'::jsonb;
 END IF;
 IF NOT coalesce(admitted,false) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='mutation scope denied'; END IF;
 IF TG_OP='DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
END $fn$;

CREATE FUNCTION @g@.effect_v1() RETURNS trigger LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE c @g@.context; row_id uuid;
BEGIN
 SELECT * INTO c FROM @g@.context WHERE xid=pg_catalog.pg_current_xact_id() AND backend=pg_catalog.pg_backend_pid() AND login=session_user;
 -- Exact internal zero-stock INSERT is not a domain effect. Every other
 -- admitted change is recorded AFTER it actually happened, not on a conflicting
 -- INSERT attempt that inserted no row. Facts roll back with their effects.
 IF FOUND AND c.phase='READY' THEN
  row_id := CASE WHEN TG_TABLE_NAME='StockVersion' THEN c.owner_id WHEN TG_OP='DELETE' THEN (pg_catalog.to_jsonb(OLD)->>'id')::uuid ELSE (pg_catalog.to_jsonb(NEW)->>'id')::uuid END;
  INSERT INTO @g@.effect_row VALUES(c.xid,TG_TABLE_NAME,row_id) ON CONFLICT DO NOTHING;
  UPDATE @g@.context SET effects=effects+1 WHERE xid=c.xid;
 END IF;
 RETURN NULL;
END $fn$;

CREATE FUNCTION @g@.fresh_receipt_v1() RETURNS trigger LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
BEGIN
 UPDATE @g@.context SET fresh_receipt=NEW.id WHERE xid=pg_catalog.pg_current_xact_id() AND backend=pg_catalog.pg_backend_pid()
  AND login=session_user AND phase='READY' AND fresh_receipt IS NULL AND proposed_receipt=NEW.id
  AND principal=NEW.principal_id AND command=NEW.command AND client_key=NEW.client_key AND payload_hash=NEW.payload_hash;
 IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='receipt admission denied'; END IF;
 RETURN NULL;
END $fn$;

CREATE FUNCTION @a@.enter_auth_v1(cmd text, actor_id uuid, session_id uuid, owner_id uuid, variant_id uuid, delivery_key text, request_hash text, receipt_id uuid)
 RETURNS uuid LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE recipe_name text; pid uuid; disabled timestamptz;
BEGIN
 IF pg_catalog.current_setting('transaction_isolation')<>'read committed' THEN
  RAISE EXCEPTION USING ERRCODE='0A000',MESSAGE='unsupported transaction isolation'; END IF;
 IF EXISTS(SELECT 1 FROM @g@.context WHERE xid=pg_catalog.pg_current_xact_id()) THEN
  RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='mutation reentry denied'; END IF;
 SELECT recipe INTO recipe_name FROM @g@.command WHERE login=session_user AND command=cmd AND revision=1;
 IF NOT FOUND OR actor_id IS NULL OR actor_id IS DISTINCT FROM owner_id OR variant_id IS NULL OR receipt_id IS NULL
  OR octet_length(delivery_key) NOT BETWEEN 1 AND 128 OR request_hash !~ '^[0-9a-f]{64}$' THEN
  RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='mutation command denied'; END IF;
 -- This closed owner recipe derives exactly one User. Other recipe families
 -- (multi-party/job/identity) are deliberately not registered or granted yet.
 SELECT disabled_at INTO disabled FROM @a@."User" WHERE id=actor_id FOR UPDATE;
 IF NOT FOUND OR disabled IS NOT NULL THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='FORBIDDEN'; END IF;
 IF NOT EXISTS(SELECT 1 FROM @a@."Session" WHERE id=session_id AND user_id=actor_id AND revoked_at IS NULL AND expires_at>pg_catalog.clock_timestamp()) THEN
  RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='FORBIDDEN'; END IF;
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

CREATE FUNCTION @a@.prepare_write_v1() RETURNS void LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE c @g@.context; n integer; row_id uuid;
BEGIN
 IF pg_catalog.current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION USING ERRCODE='0A000',MESSAGE='unsupported transaction isolation'; END IF;
 SELECT * INTO c FROM @g@.context WHERE xid=pg_catalog.pg_current_xact_id() AND backend=pg_catalog.pg_backend_pid() AND login=session_user AND phase='AUTH_LOCKED';
 IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='mutation phase denied'; END IF;
 IF EXISTS(SELECT 1 FROM @a@."MutationReceipt" WHERE principal_id=c.principal AND command=c.command AND client_key=c.client_key) THEN
  RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='receipt recovery required'; END IF;
 -- All advisory scopes precede any zero bootstrap/stock row. One stock key in
 -- this owner recipe; no caller-supplied array or generic scope expansion.
 PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(c.owner_id::text||':'||c.variant::text,0));
 INSERT INTO @g@.member_stock VALUES(c.xid,c.owner_id,c.variant);
 UPDATE @g@.context SET phase='STOCK_BOOTSTRAP' WHERE xid=c.xid;
 INSERT INTO @g@.ticket VALUES(c.xid,'StockVersion','INSERT',pg_catalog.jsonb_build_object('user_id',c.owner_id,'variant_id',c.variant,'version',0));
 INSERT INTO @a@."StockVersion"(user_id,variant_id,version) VALUES(c.owner_id,c.variant,0) ON CONFLICT DO NOTHING;
 DELETE FROM @g@.ticket WHERE xid=c.xid;
 SELECT version INTO STRICT n FROM @a@."StockVersion" WHERE user_id=c.owner_id AND variant_id=c.variant FOR UPDATE;
 UPDATE @g@.context SET initial_stock_version=n WHERE xid=c.xid;
 -- Bound the coarse complete stock set. Parent identity is immutable under
 -- this registry; unsupported parent retargeting has no runtime write grant.
 SELECT (SELECT count(*) FROM @a@."Listing" WHERE seller_id=c.owner_id AND variant_id=c.variant)
  +(SELECT count(*) FROM @a@."Reservation" WHERE seller_id=c.owner_id AND variant_id=c.variant)
  +(SELECT count(*) FROM @a@."Lot" WHERE user_id=c.owner_id AND variant_id=c.variant) INTO n;
 IF n>10000 THEN RAISE EXCEPTION USING ERRCODE='54000',MESSAGE='mutation scope too large'; END IF;
 FOR row_id IN SELECT id FROM @a@."Listing" WHERE seller_id=c.owner_id AND variant_id=c.variant ORDER BY id FOR UPDATE LOOP
  INSERT INTO @g@.member_row VALUES(c.xid,'Listing',row_id); END LOOP;
 FOR row_id IN SELECT id FROM @a@."Reservation" WHERE seller_id=c.owner_id AND variant_id=c.variant ORDER BY id FOR UPDATE LOOP
  INSERT INTO @g@.member_row VALUES(c.xid,'Reservation',row_id); END LOOP;
 FOR row_id IN SELECT id FROM @a@."Lot" WHERE user_id=c.owner_id AND variant_id=c.variant ORDER BY acquired_at,fifo_tie_id,id FOR UPDATE LOOP
  INSERT INTO @g@.member_row VALUES(c.xid,'Lot',row_id); END LOOP;
 -- Every admitted insertion uses this same User/stock parent serialization;
 -- no earlier-stage identity can be introduced by later row gates.
 UPDATE @g@.context SET phase='READY' WHERE xid=c.xid;
END $fn$;

CREATE FUNCTION @a@.finish_recovery_v1(receipt_id uuid) RETURNS void LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE c @g@.context;
BEGIN
 IF pg_catalog.current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION USING ERRCODE='0A000',MESSAGE='unsupported transaction isolation'; END IF;
 SELECT * INTO c FROM @g@.context WHERE xid=pg_catalog.pg_current_xact_id() AND backend=pg_catalog.pg_backend_pid() AND login=session_user AND phase='AUTH_LOCKED' AND effects=0 AND fresh_receipt IS NULL;
 IF NOT FOUND OR NOT EXISTS(SELECT 1 FROM @a@."MutationReceipt" WHERE id=receipt_id AND principal_id=c.principal AND command=c.command AND client_key=c.client_key AND payload_hash=c.payload_hash) THEN
  RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='receipt recovery denied'; END IF;
 UPDATE @g@.context SET phase='RECOVERED',recovered_receipt=receipt_id WHERE xid=c.xid;
 SET CONSTRAINTS ALL IMMEDIATE;
END $fn$;

CREATE FUNCTION @a@.seal_write_v1(receipt_id uuid) RETURNS void LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE c @g@.context; r @a@."MutationReceipt";
BEGIN
 IF pg_catalog.current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION USING ERRCODE='0A000',MESSAGE='unsupported transaction isolation'; END IF;
 SELECT * INTO c FROM @g@.context WHERE xid=pg_catalog.pg_current_xact_id() AND backend=pg_catalog.pg_backend_pid() AND login=session_user AND phase='READY';
 IF NOT FOUND OR c.fresh_receipt IS DISTINCT FROM receipt_id OR receipt_id IS DISTINCT FROM c.proposed_receipt OR c.effects=0 THEN
  RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='fresh receipt required'; END IF;
 SELECT * INTO STRICT r FROM @a@."MutationReceipt" WHERE id=receipt_id;
 IF c.recipe='LISTING' THEN
  IF r.resource_kind<>'Listing' OR r.outcome<>'ACCEPTED' OR NOT EXISTS(SELECT 1 FROM @g@.effect_row WHERE xid=c.xid AND relation_name='Listing' AND id=r.resource_id)
   OR NOT EXISTS(SELECT 1 FROM @a@."Listing" WHERE id=r.resource_id AND seller_id=c.owner_id AND variant_id=c.variant AND version=r.result_version)
   OR NOT EXISTS(SELECT 1 FROM @a@."StockVersion" WHERE user_id=c.owner_id AND variant_id=c.variant AND version=c.initial_stock_version+1) THEN
   RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='mutation truth mismatch'; END IF;
 ELSIF c.recipe='ADJUSTMENT' THEN
  IF r.resource_kind<>'StockAdjustment' OR r.resource_id<>c.proposed_receipt OR r.result_version<>1 OR r.outcome<>'ACCEPTED'
   OR NOT EXISTS(SELECT 1 FROM @g@.effect_row WHERE xid=c.xid AND relation_name='StockAdjustment' AND id=r.resource_id)
   OR NOT EXISTS(SELECT 1 FROM @a@."StockAdjustment" WHERE id=r.resource_id AND user_id=c.owner_id AND actor_id=c.actor AND created_receipt_id=receipt_id)
   OR NOT EXISTS(SELECT 1 FROM @a@."Outbox" WHERE id=c.proposed_receipt) THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='mutation truth mismatch'; END IF;
 ELSIF c.recipe='OUTBOX' THEN
  IF r.resource_kind<>'Outbox' OR r.resource_id<>c.proposed_receipt OR r.result_version<>1 OR r.outcome<>'ACCEPTED'
   OR NOT EXISTS(SELECT 1 FROM @a@."Outbox" WHERE id=c.proposed_receipt) THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='mutation truth mismatch'; END IF;
 ELSE RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='unknown mutation recipe'; END IF;
 UPDATE @g@.context SET phase='SEALED' WHERE xid=c.xid;
 SET CONSTRAINTS ALL IMMEDIATE;
END $fn$;
REVOKE ALL ON ALL TABLES IN SCHEMA @g@ FROM PUBLIC;
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA @g@ FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION @a@.enter_auth_v1(text,uuid,uuid,uuid,uuid,text,text,uuid),@a@.prepare_write_v1(),@a@.seal_write_v1(uuid),@a@.finish_recovery_v1(uuid) FROM PUBLIC;
$ddl$,'@a@',a),'@g@',g);
 -- Installation-only catalog loop: no runtime SQL/table/JSON dispatcher.
 FOR t IN SELECT tablename FROM pg_catalog.pg_tables WHERE schemaname=current_schema() AND tablename<>'_prisma_migrations' LOOP
  EXECUTE pg_catalog.format('CREATE TRIGGER guard_admit BEFORE INSERT OR UPDATE OR DELETE ON %s.%I FOR EACH ROW EXECUTE FUNCTION %s.admit_v1()',a,t,g);
 END LOOP;
 EXECUTE pg_catalog.format('CREATE TRIGGER guard_fresh_receipt AFTER INSERT ON %s."MutationReceipt" FOR EACH ROW EXECUTE FUNCTION %s.fresh_receipt_v1()',a,g);
 FOREACH t IN ARRAY ARRAY['Listing','StockVersion','StockAdjustment','Outbox'] LOOP
  EXECUTE pg_catalog.format('CREATE TRIGGER guard_effect AFTER INSERT OR UPDATE OR DELETE ON %s.%I FOR EACH ROW EXECUTE FUNCTION %s.effect_v1()',a,t,g);
 END LOOP;
END $install$;
COMMIT;
