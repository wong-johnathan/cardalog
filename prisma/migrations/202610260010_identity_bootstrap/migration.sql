-- Approved r2 §5.2 foundation only. No production command/role registration.
BEGIN;
DO $install$
DECLARE a text:=pg_catalog.quote_ident(current_schema()); g text:=pg_catalog.quote_ident(current_schema()||'_guard'); j text:=pg_catalog.quote_ident(current_schema()||'_jobs'); t text;
BEGIN
EXECUTE pg_catalog.replace(pg_catalog.replace(pg_catalog.replace($ddl$
ALTER TABLE @g@.command DROP CONSTRAINT command_recipe_check;
ALTER TABLE @g@.command ADD CHECK(recipe IN ('LISTING','ADJUSTMENT','OUTBOX','COMPLETE','AUTH_REGISTER'));
ALTER TABLE @g@.context DROP CONSTRAINT context_phase_check;
ALTER TABLE @g@.context ADD CHECK(phase IN ('NEW_IDENTITY','AUTH_LOCKED','STOCK_BOOTSTRAP','READY','SEALED','RECOVERED'));
ALTER TABLE @g@.context ALTER COLUMN variant DROP NOT NULL;
CREATE TABLE @g@.planned_auth(xid xid8 PRIMARY KEY REFERENCES @g@.context ON DELETE RESTRICT,session_id uuid NOT NULL,token_id uuid NOT NULL);
INSERT INTO @g@.permission VALUES ('AUTH_REGISTER','Session','INSERT'),('AUTH_REGISTER','AuthToken','INSERT'),('AUTH_REGISTER','UserProfile','INSERT'),('AUTH_REGISTER','ShareSetting','INSERT'),('AUTH_REGISTER','PreferredGame','INSERT'),('AUTH_REGISTER','MutationReceipt','INSERT');

-- A single canonical pre-User OLD+NEW stage, shared by future owned identity
-- mutations. Not an entry point and not a grant to link/erase existing Users.
CREATE FUNCTION @a@.lock_identity_keys_v1(old_email text,new_email text,old_google text,new_google text,new_id uuid) RETURNS void LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE k text;
BEGIN
 IF pg_catalog.current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION USING ERRCODE='0A000',MESSAGE='unsupported transaction isolation'; END IF;
 IF EXISTS(SELECT 1 FROM @g@.context WHERE xid=pg_catalog.pg_current_xact_id()) OR EXISTS(SELECT 1 FROM @j@.context WHERE xid=pg_catalog.pg_current_xact_id()) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='identity stage denied'; END IF;
 FOR k IN SELECT DISTINCT key COLLATE "C" FROM (
  SELECT pg_catalog.jsonb_build_array('email',v)::text key FROM unnest(ARRAY[old_email,new_email]) v WHERE v IS NOT NULL
  UNION ALL SELECT pg_catalog.jsonb_build_array('google',v)::text FROM unnest(ARRAY[old_google,new_google]) v WHERE v IS NOT NULL
  UNION ALL SELECT pg_catalog.jsonb_build_array('uuid',new_id)::text WHERE new_id IS NOT NULL
 ) keys ORDER BY key COLLATE "C" LOOP
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('identity.v1:'||k,4));
 END LOOP;
END $fn$;

CREATE FUNCTION @g@.auth_admit_v1() RETURNS trigger LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE c @g@.context; p @g@.planned_auth; v jsonb; ok boolean:=false;
BEGIN
 IF pg_catalog.current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION USING ERRCODE='0A000',MESSAGE='unsupported transaction isolation'; END IF;
 SELECT * INTO c FROM @g@.context WHERE xid=pg_catalog.pg_current_xact_id() AND backend=pg_catalog.pg_backend_pid() AND login=session_user AND recipe='AUTH_REGISTER';
 IF NOT FOUND OR TG_OP<>'INSERT' THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='auth admission denied'; END IF;
 IF NOT EXISTS(SELECT 1 FROM @g@.command WHERE login=session_user AND command=c.command AND recipe=c.recipe AND revision=1) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='auth command denied'; END IF;
 v:=pg_catalog.to_jsonb(NEW);
 IF TG_TABLE_NAME='User' AND c.phase='NEW_IDENTITY' AND (v->>'id')::uuid=c.actor AND (v->>'operator')::boolean=false AND v->>'disabled_at' IS NULL THEN
  DELETE FROM @g@.ticket WHERE xid=c.xid AND relation_name='User' AND operation='INSERT' AND tuple=v;
  IF FOUND THEN RETURN NEW; END IF;
 END IF;
 SELECT * INTO p FROM @g@.planned_auth WHERE xid=c.xid;
 IF c.phase<>'READY' OR NOT FOUND OR TG_TABLE_NAME='User' OR NOT EXISTS(SELECT 1 FROM @g@.member_user WHERE xid=c.xid AND id=c.actor)
  OR NOT EXISTS(SELECT 1 FROM @g@.permission WHERE recipe=c.recipe AND relation_name=TG_TABLE_NAME AND operation=TG_OP) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='auth scope denied'; END IF;
 IF (v->>'user_id')::uuid=c.actor THEN
  CASE TG_TABLE_NAME
   WHEN 'Session' THEN ok:=NEW.id=p.session_id AND NEW.revoked_at IS NULL AND NEW.expires_at>pg_catalog.clock_timestamp() AND octet_length(NEW.token_hash) BETWEEN 1 AND 1024;
   WHEN 'AuthToken' THEN ok:=NEW.id=p.token_id AND NEW.kind='VERIFY' AND NEW.consumed_at IS NULL AND NEW.expires_at>pg_catalog.clock_timestamp() AND octet_length(NEW.token_hash) BETWEEN 1 AND 1024;
   WHEN 'UserProfile' THEN ok:=NEW.contacts='{}'::jsonb AND NEW.contact_visibility='{}'::jsonb AND octet_length(NEW.display_name) BETWEEN 1 AND 256;
   WHEN 'ShareSetting' THEN ok:=NOT NEW.profile_public AND NOT NEW.inventory_public;
   WHEN 'PreferredGame' THEN ok:=NEW.game_code IS NULL;
   ELSE ok:=false;
  END CASE;
 END IF;
 IF NOT coalesce(ok,false) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='auth scope denied'; END IF;
 RETURN NEW;
END $fn$;

CREATE FUNCTION @a@.enter_registration_v1(cmd text,new_id uuid,email text,google text,provider text,password text,session_id uuid,token_id uuid,delivery_key text,request_hash text,receipt_id uuid) RETURNS uuid LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE pid uuid:=pg_catalog.gen_random_uuid(); tuple jsonb; x xid8:=pg_catalog.pg_current_xact_id();
BEGIN
 IF pg_catalog.current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION USING ERRCODE='0A000',MESSAGE='unsupported transaction isolation'; END IF;
 IF EXISTS(SELECT 1 FROM @g@.context WHERE xid=x) OR EXISTS(SELECT 1 FROM @j@.context WHERE xid=x) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='mutation reentry denied'; END IF;
 IF NOT EXISTS(SELECT 1 FROM @g@.command WHERE login=session_user AND command=cmd AND recipe='AUTH_REGISTER' AND revision=1)
  OR new_id IS NULL OR session_id IS NULL OR token_id IS NULL OR receipt_id IS NULL OR session_id=token_id
  OR delivery_key IS NULL OR octet_length(delivery_key) NOT BETWEEN 1 AND 128 OR request_hash IS NULL OR request_hash !~ '^[0-9a-f]{64}$'
  OR (email IS NULL AND google IS NULL) OR (email IS NOT NULL AND (email<>lower(email COLLATE "C") OR email<>btrim(email) OR octet_length(email) NOT BETWEEN 3 AND 320 OR email !~ '^[!-~]+@[!-~]+$' OR email ~ '[[:space:]]'))
  OR (google IS NOT NULL AND (octet_length(google) NOT BETWEEN 1 AND 255 OR google ~ '[[:space:][:cntrl:]]'))
  OR NOT coalesce((provider='password' AND email IS NOT NULL AND google IS NULL AND password IS NOT NULL AND octet_length(password) BETWEEN 1 AND 1024) OR (provider='google' AND google IS NOT NULL AND password IS NULL),false)
 THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='registration denied'; END IF;
 PERFORM @a@.lock_identity_keys_v1(NULL,email,NULL,google,new_id);
 -- Fresh commands after all identity waits. No late existing-User lock or attach.
 IF EXISTS(SELECT 1 FROM @a@."User" WHERE id=new_id OR email_norm=email OR google_sub=google) THEN RAISE EXCEPTION USING ERRCODE='23505',MESSAGE='registration conflict'; END IF;
 SET CONSTRAINTS @g@.guard_lifecycle DEFERRED;
 INSERT INTO @g@.context(xid,backend,login,command,recipe,phase,actor,owner_id,principal,client_key,payload_hash,proposed_receipt)
 VALUES(x,pg_catalog.pg_backend_pid(),session_user,cmd,'AUTH_REGISTER','NEW_IDENTITY',new_id,new_id,pid,delivery_key,request_hash,receipt_id);
 tuple:=pg_catalog.jsonb_build_object('id',new_id,'email_norm',email,'google_sub',google,'auth_provider',provider,'password_hash',password,'disabled_at',NULL,'operator',false,'created_at',pg_catalog.now());
 INSERT INTO @g@.ticket VALUES(x,'User','INSERT',tuple);
 INSERT INTO @a@."User" SELECT (pg_catalog.jsonb_populate_record(NULL::@a@."User",tuple)).*;
 IF EXISTS(SELECT 1 FROM @g@.ticket WHERE xid=x) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='identity ticket not consumed'; END IF;
 INSERT INTO @g@.member_user VALUES(x,new_id);
 UPDATE @g@.context SET phase='AUTH_LOCKED' WHERE xid=x;
 INSERT INTO @g@.planned_auth VALUES(x,session_id,token_id);
 INSERT INTO @g@.ticket VALUES(x,'MutationPrincipal','INSERT',pg_catalog.jsonb_build_object('id',pid,'kind','USER','user_id',new_id,'service_name',NULL));
 INSERT INTO @a@."MutationPrincipal"(id,kind,user_id) VALUES(pid,'USER',new_id);
 IF EXISTS(SELECT 1 FROM @g@.ticket WHERE xid=x) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='principal ticket not consumed'; END IF;
 PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(pid::text||':'||cmd||':'||delivery_key,1));
 RETURN pid;
END $fn$;

CREATE FUNCTION @a@.prepare_registration_v1() RETURNS void LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE c @g@.context;
BEGIN
 IF pg_catalog.current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION USING ERRCODE='0A000',MESSAGE='unsupported transaction isolation'; END IF;
 SELECT * INTO c FROM @g@.context WHERE xid=pg_catalog.pg_current_xact_id() AND backend=pg_catalog.pg_backend_pid() AND login=session_user AND recipe='AUTH_REGISTER' AND phase='AUTH_LOCKED';
 IF NOT FOUND OR NOT EXISTS(SELECT 1 FROM @g@.planned_auth WHERE xid=c.xid) OR EXISTS(SELECT 1 FROM @g@.ticket WHERE xid=c.xid)
  OR NOT EXISTS(SELECT 1 FROM @g@.member_user WHERE xid=c.xid AND id=c.actor) OR NOT EXISTS(SELECT 1 FROM @a@."User" WHERE id=c.actor AND disabled_at IS NULL AND NOT operator) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='registration phase denied'; END IF;
 UPDATE @g@.context SET phase='READY' WHERE xid=c.xid;
END $fn$;

CREATE FUNCTION @a@.seal_registration_v1(receipt_id uuid) RETURNS void LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE c @g@.context; p @g@.planned_auth;
BEGIN
 IF pg_catalog.current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION USING ERRCODE='0A000',MESSAGE='unsupported transaction isolation'; END IF;
 SELECT * INTO c FROM @g@.context WHERE xid=pg_catalog.pg_current_xact_id() AND backend=pg_catalog.pg_backend_pid() AND login=session_user AND recipe='AUTH_REGISTER' AND phase='READY';
 IF NOT FOUND OR c.fresh_receipt IS DISTINCT FROM receipt_id OR c.proposed_receipt IS DISTINCT FROM receipt_id THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='fresh registration receipt required'; END IF;
 SELECT * INTO STRICT p FROM @g@.planned_auth WHERE xid=c.xid;
 IF NOT EXISTS(SELECT 1 FROM @a@."MutationReceipt" WHERE id=receipt_id AND resource_kind='User' AND resource_id=c.actor AND result_version=0 AND outcome='REGISTERED')
  OR NOT EXISTS(SELECT 1 FROM @a@."User" WHERE id=c.actor AND disabled_at IS NULL AND NOT operator)
  OR NOT EXISTS(SELECT 1 FROM @a@."Session" WHERE id=p.session_id AND user_id=c.actor AND revoked_at IS NULL AND expires_at>pg_catalog.clock_timestamp())
  OR NOT EXISTS(SELECT 1 FROM @a@."AuthToken" WHERE id=p.token_id AND user_id=c.actor AND kind='VERIFY' AND consumed_at IS NULL AND expires_at>pg_catalog.clock_timestamp())
  OR NOT EXISTS(SELECT 1 FROM @a@."UserProfile" WHERE user_id=c.actor AND contacts='{}'::jsonb AND contact_visibility='{}'::jsonb)
  OR NOT EXISTS(SELECT 1 FROM @a@."ShareSetting" WHERE user_id=c.actor AND NOT profile_public AND NOT inventory_public)
  OR NOT EXISTS(SELECT 1 FROM @a@."PreferredGame" WHERE user_id=c.actor AND game_code IS NULL)
 THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='registration truth mismatch'; END IF;
 UPDATE @g@.context SET phase='SEALED' WHERE xid=c.xid;
 SET CONSTRAINTS ALL IMMEDIATE;
END $fn$;
REVOKE ALL ON TABLE @g@.planned_auth FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION @g@.auth_admit_v1(),@a@.lock_identity_keys_v1(text,text,text,text,uuid),@a@.enter_registration_v1(text,uuid,text,text,text,text,uuid,uuid,text,text,uuid),@a@.prepare_registration_v1(),@a@.seal_registration_v1(uuid) FROM PUBLIC;
$ddl$,'@a@',a),'@g@',g),'@j@',j);
FOREACH t IN ARRAY ARRAY['User','Session','AuthToken','UserProfile','ShareSetting','PreferredGame'] LOOP
 EXECUTE pg_catalog.format('DROP TRIGGER guard_admit ON %s.%I',a,t);
 EXECUTE pg_catalog.format('CREATE TRIGGER guard_admit BEFORE INSERT OR UPDATE OR DELETE ON %s.%I FOR EACH ROW EXECUTE FUNCTION %s.auth_admit_v1()',a,t,g);
END LOOP;
END $install$;
COMMIT;
