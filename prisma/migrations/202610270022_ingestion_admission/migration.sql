-- B7: bounded authored-fixture ingestion. 001..021 remain immutable.
-- No production source enabled; no application table/column/index/type change.
-- All plans computed server-side, fixed operation keys and exact one-use tickets.
BEGIN;
DO $install$
DECLARE a text:=pg_catalog.quote_ident(current_schema()); g text:=pg_catalog.quote_ident(current_schema()||'_guard'); j text:=pg_catalog.quote_ident(current_schema()||'_jobs'); base text; t text;
BEGIN
 EXECUTE 'ALTER TABLE '||j||'.capability ADD CONSTRAINT capability_service_022 CHECK(service IN (''auto-transfer.v1'',''ingestion.v1'')) NOT VALID';
 EXECUTE 'ALTER TABLE '||j||'.capability VALIDATE CONSTRAINT capability_service_022';
 EXECUTE 'ALTER TABLE '||j||'.capability DROP CONSTRAINT capability_service_check';
 EXECUTE 'ALTER TABLE '||j||'.capability ADD CONSTRAINT capability_kind_022 CHECK(kind IN (''auto-transfer'',''ingestion'')) NOT VALID';
 EXECUTE 'ALTER TABLE '||j||'.capability VALIDATE CONSTRAINT capability_kind_022';
 EXECUTE 'ALTER TABLE '||j||'.capability DROP CONSTRAINT capability_kind_check';
 EXECUTE 'ALTER TABLE '||g||'.command ADD CONSTRAINT command_recipe_022 CHECK(recipe IN (''LISTING'',''ADJUSTMENT'',''OUTBOX'',''COMPLETE'',''AUTH_REGISTER'',''SUBJECT_INIT'',''SUBJECT_EFFECT'',''DEAL'',''COST_RECONCILE'',''DISABLE_CLEANUP'',''INVENTORY'',''ADJUST'',''CANCEL'',''FINANCIAL_CORRECTION'',''SESSION_LOGIN'',''SESSION_LOGOUT'',''TOKEN_ISSUE'',''PASSWORD_RESET'',''PASSWORD_CHANGE'',''TOKEN_CONSUME'',''PREFERENCES'',''MESSAGE'',''TRUST'',''REPORT'',''MODERATION'',''INGESTION'')) NOT VALID';
 EXECUTE 'ALTER TABLE '||g||'.command VALIDATE CONSTRAINT command_recipe_022';
 EXECUTE 'ALTER TABLE '||g||'.command DROP CONSTRAINT command_recipe_check';
 EXECUTE 'INSERT INTO '||g||'.permission SELECT ''INGESTION'',r,o FROM unnest(ARRAY[''Card'',''Printing'',''Variant'',''SourceIdentity'',''PricePoint'',''Quarantine'',''MutationReceipt'']) r CROSS JOIN unnest(ARRAY[''INSERT'']) o';
 EXECUTE 'INSERT INTO '||g||'.permission VALUES (''INGESTION'',''Card'',''UPDATE''),(''INGESTION'',''WorkerJob'',''UPDATE'')';
 -- Extend the existing gates, not a parallel registry or runtime bypass.
 SELECT pg_catalog.pg_get_functiondef(p.oid) INTO base FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname=current_schema()||'_guard' AND p.proname='admit_v1';
 IF pg_catalog.strpos(base,' IF c.phase<>''READY''')=0 THEN RAISE EXCEPTION 'ingestion gate source mismatch'; END IF;
 base:=pg_catalog.replace(base,' IF c.phase<>''READY''',pg_catalog.replace(pg_catalog.replace($extra$
 IF c.recipe='INGESTION' AND c.phase='READY' AND TG_TABLE_NAME IN ('Card','Printing','Variant','SourceIdentity','PricePoint','Quarantine') AND TG_OP IN ('INSERT','UPDATE') THEN
  IF NOT EXISTS(SELECT 1 FROM @g@.command WHERE login=session_user AND command=c.command AND recipe='INGESTION' AND revision=1) OR NOT EXISTS(SELECT 1 FROM @g@.permission WHERE recipe='INGESTION' AND relation_name=TG_TABLE_NAME AND operation=TG_OP) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='FORBIDDEN'; END IF;
  IF NOT EXISTS(SELECT 1 FROM @a@."WorkerJob" w JOIN @j@.capability cap ON cap.login=session_user AND cap.service='ingestion.v1' AND cap.kind=w.kind AND cap.source=w.source WHERE w.id=c.job_id AND w.kind='ingestion' AND w.run_id=c.job_run AND w.fence=c.job_fence AND w.status='RUNNING' AND w.lease_until>pg_catalog.clock_timestamp()) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='FORBIDDEN'; END IF;
  DELETE FROM @g@.ticket WHERE xid=c.xid AND relation_name=TG_TABLE_NAME AND operation=TG_OP AND tuple=v;
  IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='ingestion ticket denied'; END IF;
  RETURN NEW;
 END IF;
 IF c.phase<>'READY'
$extra$,'@a@',a),'@j@',j));
 base:=pg_catalog.replace(base,'@g@',g); EXECUTE base;
 SELECT pg_catalog.pg_get_functiondef(p.oid) INTO base FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname=current_schema()||'_jobs' AND p.proname='admit_v1';
 base:=pg_catalog.replace(base,' SELECT ctx.job_id,ctx.job_run,ctx.job_fence,ctx.phase INTO e',pg_catalog.replace(pg_catalog.replace($extra$
 IF TG_OP='UPDATE' AND EXISTS(SELECT 1 FROM @g@.context ctx JOIN @j@.capability cap ON cap.login=ctx.login AND cap.service='ingestion.v1' AND cap.kind=OLD.kind AND cap.source=OLD.source JOIN @g@.command cmd ON cmd.login=ctx.login AND cmd.command=ctx.command AND cmd.recipe='INGESTION' AND cmd.revision=1 WHERE ctx.xid=pg_catalog.pg_current_xact_id() AND ctx.backend=pg_catalog.pg_backend_pid() AND ctx.login=session_user AND ctx.recipe='INGESTION' AND ctx.phase='READY' AND ctx.job_id=OLD.id AND ctx.job_run=OLD.run_id AND ctx.job_fence=OLD.fence AND OLD.kind='ingestion' AND OLD.status='RUNNING' AND OLD.lease_until>pg_catalog.clock_timestamp()) THEN
  DELETE FROM @g@.ticket WHERE xid=pg_catalog.pg_current_xact_id() AND relation_name='WorkerJob' AND operation='UPDATE' AND tuple=pg_catalog.to_jsonb(NEW);
  IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='ingestion checkpoint denied'; END IF;
  RETURN NEW;
 END IF;
 SELECT ctx.job_id,ctx.job_run,ctx.job_fence,ctx.phase INTO e
$extra$,'@g@',g),'@j@',j)); EXECUTE base;
 FOREACH t IN ARRAY ARRAY['Card','Printing','Variant','PricePoint','Quarantine'] LOOP
  EXECUTE pg_catalog.format('CREATE TRIGGER guard_effect AFTER INSERT OR UPDATE OR DELETE ON %s.%I FOR EACH ROW EXECUTE FUNCTION %s.effect_v1()',a,t,g);
 END LOOP;
 EXECUTE pg_catalog.replace(pg_catalog.replace(pg_catalog.replace($ddl$
-- Internal helper. NO runtime EXECUTE. A plan may only insert these fixed rows.
CREATE FUNCTION @a@.ingestion_insert_v1(rel text,tuple jsonb) RETURNS void LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE c @g@.context;
BEGIN
 SELECT * INTO c FROM @g@.context WHERE xid=pg_catalog.pg_current_xact_id() AND backend=pg_catalog.pg_backend_pid() AND login=session_user AND phase='READY' AND recipe='INGESTION';
 IF NOT FOUND OR rel NOT IN ('Card','Printing','Variant','SourceIdentity','PricePoint','Quarantine') THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='FORBIDDEN'; END IF;
 -- Compare the exact typed row (not transport string cents/date spellings).
 EXECUTE pg_catalog.format('SELECT pg_catalog.to_jsonb(pg_catalog.jsonb_populate_record(NULL::%s.%I,$1))','@a@',rel) INTO tuple USING tuple;
 INSERT INTO @g@.ticket VALUES(c.xid,rel,'INSERT',tuple);
 EXECUTE pg_catalog.format('INSERT INTO %s.%I SELECT (pg_catalog.jsonb_populate_record(NULL::%s.%I,$1)).*','@a@',rel,'@a@',rel) USING tuple;
 IF EXISTS(SELECT 1 FROM @g@.ticket WHERE xid=c.xid) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='unconsumed ingestion ticket'; END IF;
END $fn$;
CREATE FUNCTION @a@.enter_ingestion_v1(cmd text,jid uuid,run uuid,f bigint,delivery_key text,body jsonb) RETURNS uuid LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE w @a@."WorkerJob"; pid uuid; rid uuid:=pg_catalog.gen_random_uuid(); h text;
BEGIN
 IF pg_catalog.current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION USING ERRCODE='0A000',MESSAGE='unsupported transaction isolation'; END IF;
 IF EXISTS(SELECT 1 FROM @g@.context WHERE xid=pg_catalog.pg_current_xact_id()) OR EXISTS(SELECT 1 FROM @j@.context WHERE xid=pg_catalog.pg_current_xact_id()) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='mutation reentry denied'; END IF;
 IF cmd NOT IN ('IngestPage.v1','IngestFailure.v1','IngestReplay.v1') OR delivery_key IS NULL OR octet_length(delivery_key) NOT BETWEEN 1 AND 128 OR NOT EXISTS(SELECT 1 FROM @g@.command WHERE login=session_user AND command=cmd AND recipe='INGESTION' AND revision=1) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='FORBIDDEN'; END IF;
 -- Global service principal first, then exact partition job. Never a User lock.
 PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('principal:ingestion.v1',3));
 SELECT id INTO pid FROM @a@."MutationPrincipal" WHERE kind='WORKER' AND service_name='ingestion.v1';
 IF pid IS NULL THEN pid:=pg_catalog.gen_random_uuid(); END IF;
 SELECT * INTO w FROM @a@."WorkerJob" WHERE id=jid FOR UPDATE;
 IF NOT FOUND OR w.kind<>'ingestion' OR w.run_id IS DISTINCT FROM run OR w.fence IS DISTINCT FROM f OR w.status<>'RUNNING' OR w.lease_until<=pg_catalog.clock_timestamp() OR NOT EXISTS(SELECT 1 FROM @j@.capability WHERE login=session_user AND service='ingestion.v1' AND kind='ingestion' AND source=w.source) OR NOT EXISTS(SELECT 1 FROM @j@.partition WHERE kind='ingestion' AND source=w.source AND job_id=jid) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='FORBIDDEN'; END IF;
 h:=pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(body::text,'UTF8')),'hex');
 SET CONSTRAINTS @g@.guard_lifecycle DEFERRED;
 INSERT INTO @g@.context(xid,backend,login,command,recipe,phase,actor,owner_id,variant,principal,client_key,payload_hash,proposed_receipt,service_name,job_id,job_run,job_fence,target)
 VALUES(pg_catalog.pg_current_xact_id(),pg_catalog.pg_backend_pid(),session_user,cmd,'INGESTION','AUTH_LOCKED',pid,pid,NULL,pid,delivery_key,h,rid,'ingestion.v1',jid,run,f,jid);
 IF NOT EXISTS(SELECT 1 FROM @a@."MutationPrincipal" WHERE id=pid) THEN
  INSERT INTO @g@.ticket VALUES(pg_catalog.pg_current_xact_id(),'MutationPrincipal','INSERT',pg_catalog.jsonb_build_object('id',pid,'kind','WORKER','user_id',NULL,'service_name','ingestion.v1'));
  INSERT INTO @a@."MutationPrincipal"(id,kind,service_name) VALUES(pid,'WORKER','ingestion.v1');
 END IF;
 RETURN rid;
END $fn$;
CREATE FUNCTION @a@.seal_ingestion_v1(rid uuid) RETURNS void LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE c @g@.context;
BEGIN
 IF pg_catalog.current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION USING ERRCODE='0A000',MESSAGE='unsupported transaction isolation'; END IF;
 SELECT * INTO c FROM @g@.context WHERE xid=pg_catalog.pg_current_xact_id() AND backend=pg_catalog.pg_backend_pid() AND login=session_user AND recipe='INGESTION' AND phase='READY';
 IF NOT FOUND OR c.fresh_receipt IS DISTINCT FROM rid OR EXISTS(SELECT 1 FROM @g@.ticket WHERE xid=c.xid) OR NOT EXISTS(SELECT 1 FROM @a@."WorkerJob" w JOIN @j@.capability cap ON cap.login=session_user AND cap.service='ingestion.v1' AND cap.kind=w.kind AND cap.source=w.source WHERE w.id=c.job_id AND w.kind='ingestion' AND w.run_id=c.job_run AND w.fence=c.job_fence AND w.lease_until>pg_catalog.clock_timestamp()) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='FORBIDDEN'; END IF;
 IF NOT EXISTS(SELECT 1 FROM @a@."MutationReceipt" WHERE id=rid AND resource_kind='WorkerJob' AND resource_id=c.job_id) THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='ingestion truth mismatch'; END IF;
 UPDATE @g@.context SET phase='SEALED' WHERE xid=c.xid;
 SET CONSTRAINTS ALL IMMEDIATE;
END $fn$;
CREATE FUNCTION @a@.prepare_ingestion_v1() RETURNS uuid LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE c @g@.context; r @a@."MutationReceipt";
BEGIN
 SELECT * INTO c FROM @g@.context WHERE xid=pg_catalog.pg_current_xact_id() AND backend=pg_catalog.pg_backend_pid() AND login=session_user AND recipe='INGESTION' AND phase='AUTH_LOCKED';
 IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='FORBIDDEN'; END IF;
 SELECT * INTO r FROM @a@."MutationReceipt" WHERE principal_id=c.principal AND command=c.command AND client_key=c.client_key;
 IF FOUND THEN
  IF r.payload_hash<>c.payload_hash THEN RAISE EXCEPTION USING ERRCODE='23505',MESSAGE='IDEMPOTENCY_CONFLICT'; END IF;
  UPDATE @g@.context SET phase='RECOVERED',recovered_receipt=r.id WHERE xid=c.xid;
  SET CONSTRAINTS ALL IMMEDIATE;
  RETURN r.id;
 END IF;
 UPDATE @g@.context SET phase='READY' WHERE xid=c.xid;
 RETURN NULL;
END $fn$;
CREATE FUNCTION @a@.ingest_page_v1(jid uuid,run uuid,f bigint,page jsonb) RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
#variable_conflict use_variable
<<payload>>
DECLARE rid uuid; recovered uuid; c @g@.context; w @a@."WorkerJob"; oldcard @a@."Card"; p jsonb; attrs jsonb; tuple jsonb; reason text; cid uuid; pid uuid; vid uuid; qid uuid; priceid uuid; observed timestamptz; source text; game text; identity uuid; accepted integer:=0; quarantined integer:=0; v_now timestamptz:=pg_catalog.transaction_timestamp();
BEGIN
 -- Closed envelope. Synthetic shapes are explicitly authored, not providers.
 IF pg_catalog.current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION USING ERRCODE='0A000',MESSAGE='unsupported transaction isolation'; END IF;
 IF page IS NULL OR pg_catalog.jsonb_typeof(page)<>'object' OR page-'synthetic'-'source'-'game'-'cursor'-'previous_cursor'-'observed_at'-'snapshot_version'-'mapping_version'-'code_version'-'rows'-'replay_ids'<>'{}'::jsonb OR NOT (page ?& ARRAY['synthetic','source','game','cursor','previous_cursor','observed_at','snapshot_version','mapping_version','code_version','rows']) OR page->'synthetic'<>'true'::jsonb OR page->>'source' NOT IN ('SYNTHETIC:v1','SYNTHETIC:v2') OR page->>'game' NOT IN ('MTG','POKEMON','GA','RIFTBOUND','LORCANA') OR page->>'mapping_version'<>'synthetic-v1' OR page->>'code_version'<>'B7-v1' OR pg_catalog.jsonb_typeof(page->'rows')<>'array' OR pg_catalog.jsonb_array_length(page->'rows')>100 OR length(page->>'cursor') NOT BETWEEN 1 AND 80 OR length(page->>'snapshot_version') NOT BETWEEN 1 AND 100 OR page->>'observed_at' !~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$' THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='VALIDATION'; END IF;
 source:=page->>'source'; game:=page->>'game'; observed:=(page->>'observed_at')::timestamptz;
 IF page ? 'replay_ids' THEN
  IF pg_catalog.jsonb_typeof(page->'replay_ids')<>'array' OR pg_catalog.jsonb_array_length(page->'replay_ids') NOT BETWEEN 1 AND 100 OR pg_catalog.jsonb_array_length(page->'replay_ids')<>pg_catalog.jsonb_array_length(page->'rows') OR EXISTS(SELECT 1 FROM pg_catalog.jsonb_array_elements_text(page->'replay_ids') id WHERE NOT EXISTS(SELECT 1 FROM @a@."Quarantine" q WHERE q.id=id::uuid AND q.game_code=game::@a@."GameCode" AND q.source=payload.source AND EXISTS(SELECT 1 FROM pg_catalog.jsonb_array_elements(page->'rows') r WHERE r->>'source_id'=q.source_id))) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='FORBIDDEN'; END IF;
 END IF;
 rid:=@a@.enter_ingestion_v1(CASE WHEN page ? 'replay_ids' THEN 'IngestReplay.v1' ELSE 'IngestPage.v1' END,jid,run,f,source||':'||game||':'||(page->>'cursor'),page);
 SELECT * INTO c FROM @g@.context WHERE xid=pg_catalog.pg_current_xact_id();
 SELECT * INTO w FROM @a@."WorkerJob" WHERE id=jid;
 IF w.source IS DISTINCT FROM source||':'||game THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='FORBIDDEN'; END IF;
 recovered:=@a@.prepare_ingestion_v1();
 IF recovered IS NOT NULL THEN RETURN pg_catalog.jsonb_build_object('receipt_id',recovered,'synthetic',true); END IF;
 IF w.cursor IS DISTINCT FROM page->>'previous_cursor' THEN RAISE EXCEPTION USING ERRCODE='40001',MESSAGE='CHECKPOINT_CHANGED'; END IF;
 FOR p IN SELECT value FROM pg_catalog.jsonb_array_elements(page->'rows') LOOP
  IF pg_catalog.jsonb_typeof(p)<>'object' OR p-'source_id'-'source_card_id'-'source_printing_id'-'name'-'set_code'-'collector_number'-'language'-'finish'-'is_promo'-'release_date'-'attributes'-'faces'-'rights'-'price_cents'-'image_url'<>'{}'::jsonb OR NOT (p ?& ARRAY['source_id','source_card_id','source_printing_id','name','set_code','collector_number','language','finish','is_promo','release_date','attributes','faces','rights','price_cents']) OR length(p->>'source_id') NOT BETWEEN 1 AND 300 OR length(p->>'source_card_id') NOT BETWEEN 1 AND 300 OR length(p->>'source_printing_id') NOT BETWEEN 1 AND 300 OR length(p->>'name') NOT BETWEEN 1 AND 300 OR length(p->>'set_code') NOT BETWEEN 1 AND 100 OR length(p->>'collector_number') NOT BETWEEN 1 AND 100 OR pg_catalog.jsonb_typeof(p->'attributes')<>'object' OR pg_catalog.jsonb_typeof(p->'faces')<>'array' OR pg_catalog.jsonb_array_length(p->'faces')>10 OR pg_catalog.jsonb_typeof(p->'is_promo')<>'boolean' OR (p->>'price_cents' IS NOT NULL AND (p->>'price_cents' !~ '^(0|[1-9][0-9]{0,9})$' OR (p->>'price_cents')::bigint>1000000000)) THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='VALIDATION'; END IF;
  -- Set RFC version/variant bits on the stable namespaced digest. Raw md5
  -- bytes cast to uuid are not necessarily valid transport UUIDs.
  cid:=overlay(overlay(pg_catalog.md5(pg_catalog.jsonb_build_array(source,game,'CARD',p->>'source_card_id')::text) placing '3' from 13 for 1) placing '8' from 17 for 1)::uuid;
  pid:=overlay(overlay(pg_catalog.md5(pg_catalog.jsonb_build_array(source,game,'PRINTING',p->>'source_printing_id')::text) placing '3' from 13 for 1) placing '8' from 17 for 1)::uuid;
  vid:=overlay(overlay(pg_catalog.md5(pg_catalog.jsonb_build_array(source,game,'VARIANT',p->>'source_id')::text) placing '3' from 13 for 1) placing '8' from 17 for 1)::uuid;
  reason:=NULL;
  IF p->>'rights' IS DISTINCT FROM 'AUTHORED_FIXTURE' OR p ? 'image_url' THEN reason:='RIGHTS_UNKNOWN';
  ELSIF p->>'language' IS DISTINCT FROM 'en' OR p->>'finish' NOT IN ('NORMAL','FOIL') THEN reason:='UNSUPPORTED_VARIANT';
  ELSIF EXISTS(SELECT 1 FROM @a@."Card" WHERE game_code=game::@a@."GameCode" AND name=p->>'name' AND id<>cid) OR EXISTS(SELECT 1 FROM @a@."Printing" WHERE id=pid AND (card_id<>cid OR language<>p->>'language' OR set_code<>p->>'set_code' OR collector_number<>p->>'collector_number')) THEN reason:='AMBIGUOUS_IDENTITY';
  END IF;
  SELECT target_id INTO identity FROM @a@."SourceIdentity" WHERE game_code=game::@a@."GameCode" AND "SourceIdentity".source=payload.source AND source_id=p->>'source_id';
  IF identity IS NOT NULL AND identity<>vid THEN reason:='AMBIGUOUS_IDENTITY'; END IF;
  IF EXISTS(SELECT 1 FROM @a@."Variant" v WHERE v.id=vid AND (v.printing_id<>pid OR v.finish<>p->>'finish' OR v.language<>p->>'language')) THEN reason:='AMBIGUOUS_IDENTITY'; END IF;
  SELECT * INTO oldcard FROM @a@."Card" WHERE id=cid;
  SELECT coalesce(pg_catalog.jsonb_object_agg(key,value),'{}'::jsonb) INTO attrs FROM pg_catalog.jsonb_each(p->'attributes') WHERE key IN ('rarity','type') OR (game='MTG' AND key IN ('color','mana_value')) OR (game='POKEMON' AND key IN ('element','stage')) OR (game='GA' AND key IN ('element','level')) OR (game='RIFTBOUND' AND key IN ('domain','energy')) OR (game='LORCANA' AND key IN ('ink','inkable'));
  IF p->'attributes'<>attrs OR EXISTS(SELECT 1 FROM pg_catalog.jsonb_array_elements(p->'faces') face WHERE pg_catalog.jsonb_typeof(face)<>'object' OR face-'name'-'text'<>'{}'::jsonb) THEN reason:=coalesce(reason,'RIGHTS_UNKNOWN'); END IF;
  IF EXISTS(SELECT 1 FROM pg_catalog.jsonb_each(attrs) e WHERE pg_catalog.jsonb_typeof(e.value) NOT IN ('string','number','boolean','array')) OR EXISTS(SELECT 1 FROM pg_catalog.jsonb_array_elements(p->'faces') face WHERE pg_catalog.jsonb_typeof(face->'name') IS DISTINCT FROM 'string' OR pg_catalog.jsonb_typeof(face->'text') IS DISTINCT FROM 'string' OR length(face->>'name')>300 OR length(face->>'text')>10000) THEN reason:=coalesce(reason,'INVALID_MAPPING'); END IF;
  IF EXISTS(SELECT 1 FROM @a@."Printing" pr WHERE pr.id=pid AND (pr.faces<>p->'faces' OR pr.is_promo<>(p->>'is_promo')::boolean OR pr.release_date IS DISTINCT FROM (p->>'release_date')::date)) THEN reason:=coalesce(reason,'SOURCE_CONFLICT'); END IF;
  IF oldcard.id IS NOT NULL AND (oldcard.gameplay_fields->>'_observed_at')::timestamptz>observed THEN reason:=coalesce(reason,'OUT_OF_ORDER'); END IF;
  IF oldcard.id IS NOT NULL AND (oldcard.gameplay_fields->>'_observed_at')::timestamptz=observed AND (oldcard.gameplay_fields-'_observed_at'<>attrs OR oldcard.name<>p->>'name') THEN reason:=coalesce(reason,'SOURCE_CONFLICT'); END IF;
  IF reason IS NOT NULL THEN
   qid:=overlay(overlay(pg_catalog.md5(pg_catalog.jsonb_build_array(source,game,p->>'source_id',page->>'snapshot_version',observed,reason)::text) placing '3' from 13 for 1) placing '8' from 17 for 1)::uuid;
   IF NOT EXISTS(SELECT 1 FROM @a@."Quarantine" WHERE id=qid) THEN PERFORM @a@.ingestion_insert_v1('Quarantine',pg_catalog.jsonb_build_object('id',qid,'game_code',game,'source',source,'source_id',p->>'source_id','reason',reason,'payload_ref','sha256:'||pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p::text,'UTF8')),'hex'),'mapping_version',page->>'mapping_version','created_at',v_now)); END IF;
   quarantined:=quarantined+1; CONTINUE;
  END IF;
  attrs:=attrs||pg_catalog.jsonb_build_object('_observed_at',observed);
  IF oldcard.id IS NULL THEN
   PERFORM @a@.ingestion_insert_v1('Card',pg_catalog.jsonb_build_object('id',cid,'game_code',game,'name',p->>'name','gameplay_fields',attrs));
  ELSIF oldcard.gameplay_fields<>attrs OR oldcard.name<>p->>'name' THEN
   tuple:=pg_catalog.to_jsonb(oldcard)||pg_catalog.jsonb_build_object('gameplay_fields',attrs,'name',p->>'name');
   INSERT INTO @g@.ticket VALUES(c.xid,'Card','UPDATE',tuple);
   UPDATE @a@."Card" SET gameplay_fields=attrs,name=p->>'name' WHERE id=cid;
  END IF;
  IF NOT EXISTS(SELECT 1 FROM @a@."Printing" WHERE id=pid) THEN PERFORM @a@.ingestion_insert_v1('Printing',pg_catalog.jsonb_build_object('id',pid,'card_id',cid,'set_code',p->>'set_code','collector_number',p->>'collector_number','language',p->>'language','release_date',p->'release_date','is_promo',p->'is_promo','faces',p->'faces')); END IF;
  IF NOT EXISTS(SELECT 1 FROM @a@."Variant" WHERE id=vid) THEN PERFORM @a@.ingestion_insert_v1('Variant',pg_catalog.jsonb_build_object('id',vid,'printing_id',pid,'finish',p->>'finish','language',p->>'language')); END IF;
  IF identity IS NULL THEN PERFORM @a@.ingestion_insert_v1('SourceIdentity',pg_catalog.jsonb_build_object('game_code',game,'source',source,'source_id',p->>'source_id','target_kind','VARIANT','target_id',vid)); END IF;
  priceid:=overlay(overlay(pg_catalog.md5(pg_catalog.jsonb_build_array(source,game,vid,'USD','SNAPSHOT',observed)::text) placing '3' from 13 for 1) placing '8' from 17 for 1)::uuid;
  IF NOT EXISTS(SELECT 1 FROM @a@."PricePoint" WHERE id=priceid) THEN
   PERFORM @a@.ingestion_insert_v1('PricePoint',pg_catalog.jsonb_build_object('id',priceid,'variant_id',vid,'source',source,'currency','USD','quote_type','SNAPSHOT','source_scope','FINISH','value_cents',p->'price_cents','as_of',observed,'ingested_at',v_now));
  ELSIF EXISTS(SELECT 1 FROM @a@."PricePoint" WHERE id=priceid AND value_cents IS DISTINCT FROM (p->>'price_cents')::bigint) THEN
   qid:=overlay(overlay(pg_catalog.md5(pg_catalog.jsonb_build_array(source,game,p->>'source_id',observed,'PRICE_CONFLICT')::text) placing '3' from 13 for 1) placing '8' from 17 for 1)::uuid;
   IF NOT EXISTS(SELECT 1 FROM @a@."Quarantine" WHERE id=qid) THEN PERFORM @a@.ingestion_insert_v1('Quarantine',pg_catalog.jsonb_build_object('id',qid,'game_code',game,'source',source,'source_id',p->>'source_id','reason','PRICE_CONFLICT','payload_ref',NULL,'mapping_version',page->>'mapping_version','created_at',v_now)); END IF;
   quarantined:=quarantined+1; CONTINUE;
  END IF;
  accepted:=accepted+1;
 END LOOP;
 w.cursor:=page->>'cursor'; w.attempted_count:=w.attempted_count+pg_catalog.jsonb_array_length(page->'rows'); w.accepted_count:=w.accepted_count+accepted; w.quarantine_count:=w.quarantine_count+quarantined; w.snapshot_version:=page->>'snapshot_version'; w.mapping_version:=page->>'mapping_version'; w.code_version:=page->>'code_version';
 INSERT INTO @g@.ticket VALUES(c.xid,'WorkerJob','UPDATE',pg_catalog.to_jsonb(w));
 UPDATE @a@."WorkerJob" SET cursor=w.cursor,attempted_count=w.attempted_count,accepted_count=w.accepted_count,quarantine_count=w.quarantine_count,snapshot_version=w.snapshot_version,mapping_version=w.mapping_version,code_version=w.code_version WHERE id=jid;
 INSERT INTO @a@."MutationReceipt"(id,principal_id,command,client_key,payload_hash,resource_kind,resource_id,result_version,outcome) VALUES(rid,c.principal,c.command,c.client_key,c.payload_hash,'WorkerJob',jid,w.attempted_count,'ACCEPTED');
 PERFORM @a@.seal_ingestion_v1(rid);
 RETURN pg_catalog.jsonb_build_object('receipt_id',rid,'synthetic',true);
END $fn$;
CREATE FUNCTION @a@.record_ingestion_failure_v1(jid uuid,run uuid,f bigint,error_code text,attempt_id text) RETURNS uuid LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE rid uuid; recovered uuid; c @g@.context; w @a@."WorkerJob";
BEGIN
 IF pg_catalog.current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION USING ERRCODE='0A000',MESSAGE='unsupported transaction isolation'; END IF;
 IF error_code NOT IN ('TRANSPORT','SCHEMA','RETRY_EXHAUSTED') OR attempt_id IS NULL OR length(attempt_id) NOT BETWEEN 1 AND 80 THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='VALIDATION'; END IF;
 rid:=@a@.enter_ingestion_v1('IngestFailure.v1',jid,run,f,jid::text||':'||attempt_id,pg_catalog.jsonb_build_object('job_id',jid,'attempt_id',attempt_id,'error',error_code));
 SELECT * INTO c FROM @g@.context WHERE xid=pg_catalog.pg_current_xact_id();
 recovered:=@a@.prepare_ingestion_v1(); IF recovered IS NOT NULL THEN RETURN recovered; END IF;
 SELECT * INTO w FROM @a@."WorkerJob" WHERE id=jid;
 IF w.retries>=5 THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='RETRY_EXHAUSTED'; END IF;
 w.retries:=w.retries+1; w.retried_count:=w.retried_count+1; w.last_error:=error_code;
 INSERT INTO @g@.ticket VALUES(c.xid,'WorkerJob','UPDATE',pg_catalog.to_jsonb(w));
 UPDATE @a@."WorkerJob" SET retries=w.retries,retried_count=w.retried_count,last_error=w.last_error WHERE id=jid;
 INSERT INTO @a@."MutationReceipt"(id,principal_id,command,client_key,payload_hash,resource_kind,resource_id,result_version,outcome) VALUES(rid,c.principal,c.command,c.client_key,c.payload_hash,'WorkerJob',jid,w.retries,'FAILED');
 PERFORM @a@.seal_ingestion_v1(rid); RETURN rid;
END $fn$;
REVOKE ALL ON FUNCTION @a@.ingestion_insert_v1(text,jsonb),@a@.enter_ingestion_v1(text,uuid,uuid,bigint,text,jsonb),@a@.prepare_ingestion_v1(),@a@.seal_ingestion_v1(uuid),@a@.ingest_page_v1(uuid,uuid,bigint,jsonb),@a@.record_ingestion_failure_v1(uuid,uuid,bigint,text,text) FROM PUBLIC;
$ddl$,'@a@',a),'@g@',g),'@j@',j);
 -- Existing restricted grants preserved. New routines are owner-only until
 -- explicit provisioning transfers to isolated NOLOGIN guard and grants entries.
END $install$;
COMMIT;
