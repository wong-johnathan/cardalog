-- B2 auth lifecycle recipes (approved writer-boundary r2 REPORT.md:198 allocates
-- the auth/session/token/preference recipes to B2). Extends the closed guard
-- with the exact existing-user READY recipes that were missing from B1's
-- registration-only foundation. No guard weakened; registration (AUTH_REGISTER)
-- behaviour is preserved byte-for-byte; append-only over 001..017.
BEGIN;
DO $install$
DECLARE a text:=pg_catalog.quote_ident(current_schema()); g text:=pg_catalog.quote_ident(current_schema()||'_guard'); j text:=pg_catalog.quote_ident(current_schema()||'_jobs');
BEGIN
EXECUTE pg_catalog.replace(pg_catalog.replace(pg_catalog.replace($ddl$
ALTER TABLE @g@.command DROP CONSTRAINT command_recipe_check;
ALTER TABLE @g@.command ADD CHECK(recipe IN ('LISTING','ADJUSTMENT','OUTBOX','COMPLETE','AUTH_REGISTER','SUBJECT_INIT','SUBJECT_EFFECT','DEAL','COST_RECONCILE','DISABLE_CLEANUP','INVENTORY','ADJUST','CANCEL','FINANCIAL_CORRECTION','SESSION_LOGIN','SESSION_LOGOUT','TOKEN_ISSUE','PASSWORD_RESET','PASSWORD_CHANGE','TOKEN_CONSUME','PREFERENCES'));

-- One planned new/target session or token per existing-user auth command. NULL
-- when the recipe does not use that identity (e.g. login passes the NEW session
-- id; reset-confirm/verify pass the target AuthToken id; preferences uses the
-- actor's live session id).
CREATE TABLE @g@.auth_plan(xid xid8 PRIMARY KEY REFERENCES @g@.context ON DELETE RESTRICT,session_id uuid,token_id uuid);
REVOKE ALL ON TABLE @g@.auth_plan FROM PUBLIC;

INSERT INTO @g@.permission VALUES
 ('SESSION_LOGIN','Session','INSERT'),('SESSION_LOGIN','MutationReceipt','INSERT'),
 ('SESSION_LOGOUT','Session','UPDATE'),('SESSION_LOGOUT','MutationReceipt','INSERT'),
 ('TOKEN_ISSUE','AuthToken','INSERT'),('TOKEN_ISSUE','MutationReceipt','INSERT'),
 ('PASSWORD_RESET','User','UPDATE'),('PASSWORD_RESET','AuthToken','UPDATE'),('PASSWORD_RESET','Session','UPDATE'),('PASSWORD_RESET','MutationReceipt','INSERT'),
 ('PASSWORD_CHANGE','User','UPDATE'),('PASSWORD_CHANGE','Session','UPDATE'),('PASSWORD_CHANGE','MutationReceipt','INSERT'),
 ('TOKEN_CONSUME','AuthToken','UPDATE'),('TOKEN_CONSUME','MutationReceipt','INSERT'),
 ('PREFERENCES','PreferredGame','UPDATE'),('PREFERENCES','ShareSetting','UPDATE'),('PREFERENCES','MutationReceipt','INSERT');

-- Single-User, no-stock existing-user entry. owner_id is the exact subject being
-- operated on (resolved server-side from email/token/session, never a caller
-- field). session_id is the NEW session for login, or the actor's live session
-- for logout/change/preferences; token_id is the NEW token for reset-request or
-- the target token for reset-confirm/verify. All identity/disabled/current-state
-- checks are re-read under the User lock.
CREATE FUNCTION @a@.enter_user_v1(cmd text,owner_id uuid,session_id uuid,token_id uuid,delivery_key text,request_hash text,receipt_id uuid) RETURNS uuid LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE recipe_name text; pid uuid; disabled timestamptz;
BEGIN
 IF pg_catalog.current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION USING ERRCODE='0A000',MESSAGE='unsupported transaction isolation'; END IF;
 IF EXISTS(SELECT 1 FROM @g@.context WHERE xid=pg_catalog.pg_current_xact_id()) OR EXISTS(SELECT 1 FROM @j@.context WHERE xid=pg_catalog.pg_current_xact_id()) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='mutation reentry denied'; END IF;
 SELECT recipe INTO recipe_name FROM @g@.command WHERE login=session_user AND command=cmd AND revision=1;
 IF NOT FOUND OR owner_id IS NULL OR receipt_id IS NULL OR octet_length(delivery_key) NOT BETWEEN 1 AND 128 OR request_hash !~ '^[0-9a-f]{64}$' THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='mutation command denied'; END IF;
 IF recipe_name NOT IN ('SESSION_LOGIN','SESSION_LOGOUT','TOKEN_ISSUE','PASSWORD_RESET','PASSWORD_CHANGE','TOKEN_CONSUME','PREFERENCES') THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='mutation command denied'; END IF;
 -- Closed parameter shape per recipe: no caller-controlled session/token mixing.
 IF recipe_name IN ('SESSION_LOGIN','SESSION_LOGOUT') AND (session_id IS NULL OR token_id IS NOT NULL) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='mutation command denied'; END IF;
 IF recipe_name='TOKEN_ISSUE' AND (token_id IS NULL OR session_id IS NOT NULL) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='mutation command denied'; END IF;
 IF recipe_name IN ('PASSWORD_RESET','TOKEN_CONSUME') AND (token_id IS NULL OR session_id IS NOT NULL) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='mutation command denied'; END IF;
 IF recipe_name IN ('PASSWORD_CHANGE','PREFERENCES') AND (session_id IS NULL OR token_id IS NOT NULL) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='mutation command denied'; END IF;
 -- Take the actual User lock and re-read current state. Disabled subjects deny.
 SELECT disabled_at INTO disabled FROM @a@."User" WHERE id=owner_id FOR UPDATE;
 IF NOT FOUND OR disabled IS NOT NULL THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='FORBIDDEN'; END IF;
 -- Authenticated recipes require a live, non-revoked session of the subject.
 IF recipe_name IN ('SESSION_LOGOUT','PASSWORD_CHANGE','PREFERENCES') THEN
  IF NOT EXISTS(SELECT 1 FROM @a@."Session" WHERE id=session_id AND user_id=owner_id AND revoked_at IS NULL AND expires_at>pg_catalog.clock_timestamp()) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='FORBIDDEN'; END IF;
 END IF;
 -- Token recipes require the exact unconsumed, unexpired, correctly-kind token.
 IF recipe_name IN ('PASSWORD_RESET','TOKEN_CONSUME') THEN
  IF NOT EXISTS(SELECT 1 FROM @a@."AuthToken" WHERE id=token_id AND user_id=owner_id AND consumed_at IS NULL AND expires_at>pg_catalog.clock_timestamp() AND ((recipe_name='PASSWORD_RESET' AND kind='RESET') OR (recipe_name='TOKEN_CONSUME' AND kind='VERIFY'))) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='FORBIDDEN'; END IF;
 END IF;
 SELECT id INTO pid FROM @a@."MutationPrincipal" WHERE user_id=owner_id AND kind='USER';
 IF pid IS NULL THEN pid:=pg_catalog.gen_random_uuid(); END IF;
 SET CONSTRAINTS @g@.guard_lifecycle DEFERRED;
 INSERT INTO @g@.context(xid,backend,login,command,recipe,phase,actor,owner_id,variant,principal,client_key,payload_hash,proposed_receipt)
 VALUES(pg_catalog.pg_current_xact_id(),pg_catalog.pg_backend_pid(),session_user,cmd,recipe_name,'AUTH_LOCKED',owner_id,owner_id,NULL,pid,delivery_key,request_hash,receipt_id);
 INSERT INTO @g@.member_user VALUES(pg_catalog.pg_current_xact_id(),owner_id);
 IF NOT EXISTS(SELECT 1 FROM @a@."MutationPrincipal" WHERE id=pid) THEN
  INSERT INTO @g@.ticket VALUES(pg_catalog.pg_current_xact_id(),'MutationPrincipal','INSERT',pg_catalog.jsonb_build_object('id',pid,'kind','USER','user_id',owner_id,'service_name',NULL));
  INSERT INTO @a@."MutationPrincipal"(id,kind,user_id) VALUES(pid,'USER',owner_id);
  DELETE FROM @g@.ticket WHERE xid=pg_catalog.pg_current_xact_id();
 END IF;
 INSERT INTO @g@.auth_plan VALUES(pg_catalog.pg_current_xact_id(),session_id,token_id);
 PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(pid::text||':'||cmd||':'||delivery_key,1));
 RETURN pid;
END $fn$;

-- No stock bootstrap or variant scope for auth commands: the subject User is
-- already locked and membered. Re-reads current session/disabled state before
-- releasing to READY.
CREATE FUNCTION @a@.prepare_user_v1() RETURNS void LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE c @g@.context;
BEGIN
 IF pg_catalog.current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION USING ERRCODE='0A000',MESSAGE='unsupported transaction isolation'; END IF;
 SELECT * INTO c FROM @g@.context WHERE xid=pg_catalog.pg_current_xact_id() AND backend=pg_catalog.pg_backend_pid() AND login=session_user AND phase='AUTH_LOCKED' AND recipe IN ('SESSION_LOGIN','SESSION_LOGOUT','TOKEN_ISSUE','PASSWORD_RESET','PASSWORD_CHANGE','TOKEN_CONSUME','PREFERENCES');
 IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='auth phase denied'; END IF;
 IF EXISTS(SELECT 1 FROM @a@."MutationReceipt" WHERE principal_id=c.principal AND command=c.command AND client_key=c.client_key) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='receipt recovery required'; END IF;
 IF NOT EXISTS(SELECT 1 FROM @g@.member_user WHERE xid=c.xid AND id=c.owner_id) OR NOT EXISTS(SELECT 1 FROM @a@."User" WHERE id=c.owner_id AND disabled_at IS NULL) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='auth phase denied'; END IF;
 IF c.recipe IN ('SESSION_LOGOUT','PASSWORD_CHANGE','PREFERENCES') THEN
  IF NOT EXISTS(SELECT 1 FROM @a@."Session" s JOIN @g@.auth_plan ap ON ap.xid=c.xid WHERE s.id=ap.session_id AND s.user_id=c.owner_id AND s.revoked_at IS NULL AND s.expires_at>pg_catalog.clock_timestamp()) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='session no longer valid'; END IF;
 END IF;
 UPDATE @g@.context SET phase='READY' WHERE xid=c.xid;
END $fn$;

-- Per-recipe authoritative truth, fresh-receipt requirement and the
-- verified-sharing gate. All effects are recorded by auth_admit_v1 into the
-- same effect_row ledger the domain gates use, so "password changed" is proven
-- without granting the guard owner any password_hash read.
CREATE FUNCTION @a@.seal_user_v1(receipt_id uuid) RETURNS void LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE c @g@.context; ap @g@.auth_plan;
BEGIN
 IF pg_catalog.current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION USING ERRCODE='0A000',MESSAGE='unsupported transaction isolation'; END IF;
 SELECT * INTO c FROM @g@.context WHERE xid=pg_catalog.pg_current_xact_id() AND backend=pg_catalog.pg_backend_pid() AND login=session_user AND phase='READY' AND recipe IN ('SESSION_LOGIN','SESSION_LOGOUT','TOKEN_ISSUE','PASSWORD_RESET','PASSWORD_CHANGE','TOKEN_CONSUME','PREFERENCES');
 IF NOT FOUND OR c.fresh_receipt IS DISTINCT FROM receipt_id OR c.proposed_receipt IS DISTINCT FROM receipt_id THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='fresh auth receipt required'; END IF;
 SELECT * INTO STRICT ap FROM @g@.auth_plan WHERE xid=c.xid;
 CASE c.recipe
  WHEN 'SESSION_LOGIN' THEN
   IF NOT EXISTS(SELECT 1 FROM @a@."Session" WHERE id=ap.session_id AND user_id=c.owner_id AND revoked_at IS NULL AND expires_at>pg_catalog.clock_timestamp())
    OR NOT EXISTS(SELECT 1 FROM @g@.effect_row WHERE xid=c.xid AND relation_name='Session' AND id=ap.session_id) THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='auth truth mismatch'; END IF;
  WHEN 'SESSION_LOGOUT' THEN
   IF NOT EXISTS(SELECT 1 FROM @a@."Session" WHERE id=ap.session_id AND user_id=c.owner_id AND revoked_at IS NOT NULL)
    OR NOT EXISTS(SELECT 1 FROM @g@.effect_row WHERE xid=c.xid AND relation_name='Session' AND id=ap.session_id) THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='auth truth mismatch'; END IF;
  WHEN 'TOKEN_ISSUE' THEN
   IF NOT EXISTS(SELECT 1 FROM @a@."AuthToken" WHERE id=ap.token_id AND user_id=c.owner_id AND kind='RESET' AND consumed_at IS NULL AND expires_at>pg_catalog.clock_timestamp())
    OR NOT EXISTS(SELECT 1 FROM @g@.effect_row WHERE xid=c.xid AND relation_name='AuthToken' AND id=ap.token_id) THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='auth truth mismatch'; END IF;
  WHEN 'PASSWORD_RESET' THEN
   IF NOT EXISTS(SELECT 1 FROM @a@."AuthToken" WHERE id=ap.token_id AND user_id=c.owner_id AND kind='RESET' AND consumed_at IS NOT NULL)
    OR NOT EXISTS(SELECT 1 FROM @g@.effect_row WHERE xid=c.xid AND relation_name='User' AND id=c.owner_id) THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='auth truth mismatch'; END IF;
  WHEN 'PASSWORD_CHANGE' THEN
   IF NOT EXISTS(SELECT 1 FROM @g@.effect_row WHERE xid=c.xid AND relation_name='User' AND id=c.owner_id) THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='auth truth mismatch'; END IF;
  WHEN 'TOKEN_CONSUME' THEN
   IF NOT EXISTS(SELECT 1 FROM @a@."AuthToken" WHERE id=ap.token_id AND user_id=c.owner_id AND kind='VERIFY' AND consumed_at IS NOT NULL)
    OR NOT EXISTS(SELECT 1 FROM @g@.effect_row WHERE xid=c.xid AND relation_name='AuthToken' AND id=ap.token_id) THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='auth truth mismatch'; END IF;
  WHEN 'PREFERENCES' THEN
   IF NOT EXISTS(SELECT 1 FROM @g@.effect_row WHERE xid=c.xid AND relation_name='PreferredGame' AND id=c.owner_id)
    OR NOT EXISTS(SELECT 1 FROM @g@.effect_row WHERE xid=c.xid AND relation_name='ShareSetting' AND id=c.owner_id) THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='auth truth mismatch'; END IF;
   -- Verified-sharing gate: enabling profile/inventory sharing requires a
   -- server-derived verified identity (Google link or a consumed VERIFY token).
   -- Re-reads current state at seal time, never a caller-supplied flag.
   IF EXISTS(SELECT 1 FROM @a@."ShareSetting" WHERE user_id=c.owner_id AND (profile_public OR inventory_public))
    AND NOT EXISTS(SELECT 1 FROM @a@."User" u WHERE u.id=c.owner_id AND (u.google_sub IS NOT NULL OR EXISTS(SELECT 1 FROM @a@."AuthToken" t WHERE t.user_id=u.id AND t.kind='VERIFY' AND t.consumed_at IS NOT NULL))) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='sharing requires verified identity'; END IF;
  ELSE RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='unknown auth recipe';
 END CASE;
 UPDATE @g@.context SET phase='SEALED' WHERE xid=c.xid;
 SET CONSTRAINTS ALL IMMEDIATE;
END $fn$;

-- Extend the auth-table admission gate with the exact existing-user recipes
-- while preserving the AUTH_REGISTER registration path unchanged.
CREATE OR REPLACE FUNCTION @g@.auth_admit_v1() RETURNS trigger LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE c @g@.context; p @g@.planned_auth; ap @g@.auth_plan; v jsonb; o jsonb; ok boolean:=false; row_id uuid;
BEGIN
 IF pg_catalog.current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION USING ERRCODE='0A000',MESSAGE='unsupported transaction isolation'; END IF;
 SELECT * INTO c FROM @g@.context WHERE xid=pg_catalog.pg_current_xact_id() AND backend=pg_catalog.pg_backend_pid() AND login=session_user;
 IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='auth admission denied'; END IF;
 IF NOT EXISTS(SELECT 1 FROM @g@.command WHERE login=session_user AND command=c.command AND recipe=c.recipe AND revision=1) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='auth command denied'; END IF;
 v:=pg_catalog.to_jsonb(NEW);
 o:=CASE WHEN TG_OP='INSERT' THEN NULL ELSE pg_catalog.to_jsonb(OLD) END;
 -- ===== AUTH_REGISTER (registration, unchanged) =====
 IF c.recipe='AUTH_REGISTER' THEN
  IF TG_TABLE_NAME='User' AND c.phase='NEW_IDENTITY' AND TG_OP='INSERT' AND (v->>'id')::uuid=c.actor AND (v->>'operator')::boolean=false AND v->>'disabled_at' IS NULL THEN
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
 END IF;
 -- ===== existing-user auth lifecycle recipes =====
 IF c.recipe IN ('SESSION_LOGIN','SESSION_LOGOUT','TOKEN_ISSUE','PASSWORD_RESET','PASSWORD_CHANGE','TOKEN_CONSUME','PREFERENCES') THEN
  SELECT * INTO ap FROM @g@.auth_plan WHERE xid=c.xid;
  IF c.phase<>'READY' OR NOT FOUND OR NOT EXISTS(SELECT 1 FROM @g@.member_user WHERE xid=c.xid AND id=c.owner_id)
   OR NOT EXISTS(SELECT 1 FROM @g@.permission WHERE recipe=c.recipe AND relation_name=TG_TABLE_NAME AND operation=TG_OP) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='auth scope denied'; END IF;
  ok:=false;
  CASE TG_TABLE_NAME
   WHEN 'Session' THEN
    IF TG_OP='INSERT' AND c.recipe='SESSION_LOGIN' THEN
     ok:=NEW.id=ap.session_id AND NEW.user_id=c.owner_id AND NEW.revoked_at IS NULL AND NEW.expires_at>pg_catalog.clock_timestamp() AND octet_length(NEW.token_hash) BETWEEN 1 AND 1024;
    ELSIF TG_OP='UPDATE' AND c.recipe IN ('SESSION_LOGOUT','PASSWORD_RESET','PASSWORD_CHANGE') THEN
     ok:=NEW.id=OLD.id AND NEW.user_id=OLD.user_id AND NEW.user_id=c.owner_id AND OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL AND NEW.token_hash=OLD.token_hash AND NEW.expires_at=OLD.expires_at;
     IF c.recipe='SESSION_LOGOUT' AND NEW.id IS DISTINCT FROM ap.session_id THEN ok:=false; END IF;
    END IF;
   WHEN 'AuthToken' THEN
    IF TG_OP='INSERT' AND c.recipe='TOKEN_ISSUE' THEN
     ok:=NEW.id=ap.token_id AND NEW.user_id=c.owner_id AND NEW.kind='RESET' AND NEW.consumed_at IS NULL AND NEW.expires_at>pg_catalog.clock_timestamp() AND octet_length(NEW.token_hash) BETWEEN 1 AND 1024;
    ELSIF TG_OP='UPDATE' AND c.recipe IN ('PASSWORD_RESET','TOKEN_CONSUME') THEN
     ok:=NEW.id=ap.token_id AND NEW.id=OLD.id AND NEW.user_id=OLD.user_id AND NEW.user_id=c.owner_id AND OLD.consumed_at IS NULL AND NEW.consumed_at IS NOT NULL AND NEW.kind=OLD.kind AND NEW.token_hash=OLD.token_hash AND NEW.expires_at=OLD.expires_at AND ((c.recipe='PASSWORD_RESET' AND NEW.kind='RESET') OR (c.recipe='TOKEN_CONSUME' AND NEW.kind='VERIFY'));
    END IF;
   WHEN 'User' THEN
    IF TG_OP='UPDATE' AND c.recipe IN ('PASSWORD_RESET','PASSWORD_CHANGE') THEN
     ok:=NEW.id=OLD.id AND NEW.id=c.owner_id
      AND NEW.operator IS NOT DISTINCT FROM OLD.operator AND NEW.auth_provider IS NOT DISTINCT FROM OLD.auth_provider
      AND NEW.email_norm IS NOT DISTINCT FROM OLD.email_norm AND NEW.google_sub IS NOT DISTINCT FROM OLD.google_sub
      AND NEW.disabled_at IS NOT DISTINCT FROM OLD.disabled_at AND NEW.created_at IS NOT DISTINCT FROM OLD.created_at
      AND NEW.password_hash IS NOT NULL AND NEW.password_hash LIKE 'scrypt$%' AND NEW.password_hash IS DISTINCT FROM OLD.password_hash;
    END IF;
   WHEN 'PreferredGame' THEN
    IF TG_OP='UPDATE' AND c.recipe='PREFERENCES' THEN ok:=NEW.user_id=OLD.user_id AND NEW.user_id=c.owner_id; END IF;
   WHEN 'ShareSetting' THEN
    IF TG_OP='UPDATE' AND c.recipe='PREFERENCES' THEN ok:=NEW.user_id=OLD.user_id AND NEW.user_id=c.owner_id; END IF;
   ELSE ok:=false;
  END CASE;
  IF NOT coalesce(ok,false) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='auth scope denied'; END IF;
  -- Record the admitted effect into the shared effect ledger so the seal can
  -- prove the change actually happened without reading password hashes.
  row_id:=CASE WHEN TG_TABLE_NAME IN ('ShareSetting','PreferredGame') THEN (v->>'user_id')::uuid ELSE (v->>'id')::uuid END;
  INSERT INTO @g@.effect_row VALUES(c.xid,TG_TABLE_NAME,row_id) ON CONFLICT DO NOTHING;
  UPDATE @g@.context SET effects=effects+1 WHERE xid=c.xid;
  RETURN NEW;
 END IF;
 RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='auth admission denied';
END $fn$;

REVOKE EXECUTE ON FUNCTION @a@.enter_user_v1(text,uuid,uuid,uuid,text,text,uuid),@a@.prepare_user_v1(),@a@.seal_user_v1(uuid),@g@.auth_admit_v1() FROM PUBLIC;
$ddl$,'@a@',a),'@g@',g),'@j@',j);
END $install$;
COMMIT;
