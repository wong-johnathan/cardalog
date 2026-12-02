-- TCGCSV is a distinct, owner-approved private-use source. Historical fixture
-- admission (022) and its guards are unchanged. No approval is seeded.
BEGIN;
-- A market product is a conservatively distinct card identity. A display
-- name is not an identity: products may share names, even within one game.
ALTER TABLE "Card" DROP CONSTRAINT "Card_game_code_name_key";
CREATE INDEX "Card_game_code_name_idx" ON "Card"(game_code,name);
CREATE UNIQUE INDEX source_identity_tcgcsv_variant ON "SourceIdentity"(game_code,source,target_id)
 WHERE source='TCGCSV' AND target_kind='VARIANT';
CREATE INDEX price_tcgcsv_observed ON "PricePoint"(as_of DESC,variant_id)
 WHERE source='TCGCSV' AND quote_type='MARKET' AND currency='USD' AND source_scope='FINISH';

-- This table is migrator-owned approval evidence, not a runtime write recipe.
-- Only the administrator may grant/revoke approval; runtime roles get only
-- read access to the necessary columns through explicit provisioning.
CREATE TABLE "ProviderApproval" (
 game_code "GameCode" NOT NULL REFERENCES "Game"(code),
 source text NOT NULL CHECK(source='TCGCSV'),
 approval_ref text NOT NULL CHECK(length(btrim(approval_ref)) BETWEEN 1 AND 1000 AND length(approval_ref)<=1000),
 approved_at timestamptz NOT NULL,
 enabled boolean NOT NULL DEFAULT false,
 PRIMARY KEY(game_code,source),
 CHECK(game_code IN ('MTG','POKEMON','LORCANA','RIFTBOUND'))
);
REVOKE ALL ON TABLE "ProviderApproval" FROM PUBLIC;

-- Operator status, never approval evidence, job credentials or internal IDs.
-- The administrator owns this read-only, four-game projection.
CREATE VIEW "TCGCSVSyncStatus" WITH (security_barrier=true) AS
 SELECT g.code game_code,coalesce(a.enabled,false) enabled,a.approved_at,w.cursor,w.snapshot_version,
 w.status,w.started_at,w.completed_at,w.attempted_count,w.accepted_count,w.quarantine_count,w.retried_count,w.last_error,w.lease_until
 FROM "Game" g
 LEFT JOIN "ProviderApproval" a ON a.game_code=g.code AND a.source='TCGCSV'
 LEFT JOIN LATERAL (
  SELECT j.cursor,j.snapshot_version,j.status,j.started_at,j.completed_at,j.attempted_count,j.accepted_count,j.quarantine_count,j.retried_count,j.last_error,j.lease_until
  FROM "WorkerJob" j WHERE j.kind='ingestion' AND j.source='TCGCSV:'||g.code::text ORDER BY j.started_at DESC,j.id DESC LIMIT 1
 ) w ON true
 WHERE g.code IN ('MTG','POKEMON','LORCANA','RIFTBOUND');
REVOKE ALL ON TABLE "TCGCSVSyncStatus" FROM PUBLIC;

DO $install$
DECLARE a text:=pg_catalog.quote_ident(current_schema()); g text:=pg_catalog.quote_ident(current_schema()||'_guard');
BEGIN
 EXECUTE pg_catalog.replace(pg_catalog.replace($ddl$
CREATE FUNCTION @a@.ingest_tcgcsv_page_v1(jid uuid,run uuid,f bigint,page jsonb) RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
#variable_conflict use_variable
<<payload>>
DECLARE rid uuid; recovered uuid; c @g@.context; w @a@."WorkerJob";
 oldcard @a@."Card"; p jsonb; attrs jsonb; tuple jsonb; reason text; cid uuid; pid uuid; vid uuid; qid uuid; priceid uuid;
 observed timestamptz; game text; external_variant text; identity @a@."SourceIdentity";
 accepted integer:=0; quarantined integer:=0; v_now timestamptz:=pg_catalog.transaction_timestamp(); promo boolean;
BEGIN
 IF pg_catalog.current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION USING ERRCODE='0A000',MESSAGE='unsupported transaction isolation'; END IF;
 -- Closed envelope. These are factual product fields and MARKET USD quotes;
 -- no art, text, caller-selected canonical IDs, or alternate provider flag.
 IF page IS NULL OR pg_catalog.jsonb_typeof(page) IS DISTINCT FROM 'object'
  OR page-'source'-'game'-'cursor'-'previous_cursor'-'observed_at'-'snapshot_version'-'mapping_version'-'code_version'-'rows'<>'{}'::jsonb
  OR NOT (page ?& ARRAY['source','game','cursor','previous_cursor','observed_at','snapshot_version','mapping_version','code_version','rows'])
  OR page->>'source' IS DISTINCT FROM 'TCGCSV'
  OR coalesce(page->>'game','') NOT IN ('MTG','POKEMON','LORCANA','RIFTBOUND')
  OR page->>'mapping_version' IS DISTINCT FROM 'tcgcsv-v1' OR page->>'code_version' IS DISTINCT FROM 'TCGCSV-v1'
  OR pg_catalog.jsonb_typeof(page->'rows') IS DISTINCT FROM 'array'
  OR pg_catalog.jsonb_typeof(page->'cursor') IS DISTINCT FROM 'string' OR length(page->>'cursor') NOT BETWEEN 1 AND 80
  OR (page->'previous_cursor'<>'null'::jsonb AND (pg_catalog.jsonb_typeof(page->'previous_cursor') IS DISTINCT FROM 'string' OR length(page->>'previous_cursor') NOT BETWEEN 1 AND 80))
  OR page->>'cursor' IS NOT DISTINCT FROM page->>'previous_cursor'
  OR pg_catalog.jsonb_typeof(page->'observed_at') IS DISTINCT FROM 'string'
  OR coalesce(page->>'observed_at','') !~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$'
  OR page->>'snapshot_version' IS DISTINCT FROM page->>'observed_at'
 THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='VALIDATION'; END IF;
 IF pg_catalog.jsonb_array_length(page->'rows')>100 THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='VALIDATION'; END IF;
 game:=page->>'game'; observed:=(page->>'observed_at')::timestamptz;
 IF observed>pg_catalog.clock_timestamp() THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='FUTURE_SNAPSHOT'; END IF;
 -- The migrator serializes approval/capability updates with the same
 -- advisory lock held by enter_ingestion_v1. Validate after it is acquired.
 rid:=@a@.enter_ingestion_v1('IngestPage.v1',jid,run,f,'TCGCSV:'||game||':'||(page->>'cursor'),page);
 SELECT * INTO c FROM @g@.context WHERE xid=pg_catalog.pg_current_xact_id();
 SELECT * INTO w FROM @a@."WorkerJob" WHERE id=jid;
 IF w.source IS DISTINCT FROM 'TCGCSV:'||game OR NOT EXISTS(
  SELECT 1 FROM @a@."ProviderApproval" a WHERE a.game_code=game::@a@."GameCode" AND a.source='TCGCSV' AND a.enabled AND a.approved_at<=pg_catalog.clock_timestamp()
 ) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='FORBIDDEN'; END IF;
 recovered:=@a@.prepare_ingestion_v1();
 IF recovered IS NOT NULL THEN RETURN pg_catalog.jsonb_build_object('receipt_id',recovered,'source','TCGCSV','synthetic',false); END IF;
 IF w.cursor IS DISTINCT FROM page->>'previous_cursor' THEN RAISE EXCEPTION USING ERRCODE='40001',MESSAGE='CHECKPOINT_CHANGED'; END IF;
 IF w.snapshot_version IS NOT NULL AND w.snapshot_version::timestamptz>observed THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='OUT_OF_ORDER_SNAPSHOT'; END IF;

 FOR p IN SELECT value FROM pg_catalog.jsonb_array_elements(page->'rows') LOOP
  IF pg_catalog.jsonb_typeof(p) IS DISTINCT FROM 'object'
   OR p-'product_id'-'group_id'-'name'-'set_name'-'collector_number'-'attributes'-'finish'-'market_price_cents'<>'{}'::jsonb
   OR NOT (p ?& ARRAY['product_id','group_id','name','set_name','collector_number','attributes','finish','market_price_cents'])
   OR pg_catalog.jsonb_typeof(p->'product_id') IS DISTINCT FROM 'string' OR coalesce(p->>'product_id','') !~ '^[1-9][0-9]{0,19}$'
   OR pg_catalog.jsonb_typeof(p->'group_id') IS DISTINCT FROM 'string' OR coalesce(p->>'group_id','') !~ '^[1-9][0-9]{0,19}$'
   OR pg_catalog.jsonb_typeof(p->'name') IS DISTINCT FROM 'string' OR length(btrim(p->>'name')) NOT BETWEEN 1 AND 300 OR length(p->>'name')>300
   OR pg_catalog.jsonb_typeof(p->'set_name') IS DISTINCT FROM 'string' OR length(btrim(p->>'set_name')) NOT BETWEEN 1 AND 300 OR length(p->>'set_name')>300
   OR pg_catalog.jsonb_typeof(p->'collector_number') IS DISTINCT FROM 'string' OR length(btrim(p->>'collector_number')) NOT BETWEEN 1 AND 100 OR length(p->>'collector_number')>100
   OR pg_catalog.jsonb_typeof(p->'finish') IS DISTINCT FROM 'string' OR length(p->>'finish') NOT BETWEEN 1 AND 80
   OR pg_catalog.jsonb_typeof(p->'attributes') IS DISTINCT FROM 'object'
   OR (p->'market_price_cents'<>'null'::jsonb AND (pg_catalog.jsonb_typeof(p->'market_price_cents') IS DISTINCT FROM 'string' OR coalesce(p->>'market_price_cents','') !~ '^(0|[1-9][0-9]{0,9})$'))
  THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='VALIDATION'; END IF;
  IF (p->>'market_price_cents')::bigint>1000000000 THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='VALIDATION'; END IF;
  -- Canonical IDs never use display names or guessed cross-source identities.
  external_variant:=(p->>'product_id')||':'||(p->>'finish');
  cid:=overlay(overlay(pg_catalog.md5(pg_catalog.jsonb_build_array('TCGCSV',game,'CARD',p->>'product_id')::text) placing '3' from 13 for 1) placing '8' from 17 for 1)::uuid;
  pid:=overlay(overlay(pg_catalog.md5(pg_catalog.jsonb_build_array('TCGCSV',game,'PRINTING',p->>'product_id')::text) placing '3' from 13 for 1) placing '8' from 17 for 1)::uuid;
  vid:=overlay(overlay(pg_catalog.md5(pg_catalog.jsonb_build_array('TCGCSV',game,'VARIANT',external_variant)::text) placing '3' from 13 for 1) placing '8' from 17 for 1)::uuid;
  priceid:=overlay(overlay(pg_catalog.md5(pg_catalog.jsonb_build_array('TCGCSV',game,vid,'USD','MARKET',pg_catalog.to_char(observed AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'))::text) placing '3' from 13 for 1) placing '8' from 17 for 1)::uuid;
  reason:=NULL;
  IF p->>'finish' NOT IN ('NORMAL','FOIL','HOLOFOIL','REVERSE_HOLOFOIL','COLD_FOIL','ETCHED_FOIL','FIRST_EDITION_NORMAL','FIRST_EDITION_HOLOFOIL','UNLIMITED_NORMAL','UNLIMITED_HOLOFOIL','SHADOWLESS_NORMAL','SHADOWLESS_HOLOFOIL') THEN reason:='UNSUPPORTED_VARIANT'; END IF;
  SELECT coalesce(pg_catalog.jsonb_object_agg(key,value),'{}'::jsonb) INTO attrs FROM pg_catalog.jsonb_each(p->'attributes')
   WHERE key IN ('rarity','type') OR (game='MTG' AND key IN ('color','mana_value'))
    OR (game='POKEMON' AND key IN ('element','stage')) OR (game='RIFTBOUND' AND key IN ('domain','energy')) OR (game='LORCANA' AND key IN ('ink','inkable'));
  IF p->'attributes'<>attrs OR EXISTS(SELECT 1 FROM pg_catalog.jsonb_each(attrs) e WHERE NOT CASE pg_catalog.jsonb_typeof(e.value)
   WHEN 'string' THEN length(btrim(e.value#>>'{}')) BETWEEN 1 AND 300 AND length(e.value#>>'{}')<=300
   WHEN 'boolean' THEN true
   WHEN 'number' THEN e.value::text ~ '^-?(0|[1-9][0-9]{0,15})$' AND abs((e.value::text)::numeric)<=9007199254740991
   WHEN 'array' THEN pg_catalog.jsonb_array_length(e.value)<=20 AND NOT EXISTS(SELECT 1 FROM pg_catalog.jsonb_array_elements(e.value) item WHERE pg_catalog.jsonb_typeof(item) IS DISTINCT FROM 'string' OR length(btrim(item#>>'{}')) NOT BETWEEN 1 AND 300 OR length(item#>>'{}')>300)
   ELSE false END) THEN reason:=coalesce(reason,'INVALID_MAPPING'); END IF;
  attrs:=attrs||pg_catalog.jsonb_build_object('set_name',p->>'set_name');
  -- Promo is affirmative only where the factual rarity explicitly identifies it.
  promo:=coalesce(lower(attrs->>'rarity')='promo',false);
  SELECT * INTO oldcard FROM @a@."Card" WHERE id=cid;
  SELECT * INTO identity FROM @a@."SourceIdentity" s WHERE s.game_code=game::@a@."GameCode" AND s.source='TCGCSV' AND s.source_id=external_variant;
  IF (oldcard.id IS NOT NULL AND oldcard.game_code<>game::@a@."GameCode")
   OR (identity.target_id IS NOT NULL AND (identity.target_id<>vid OR identity.target_kind<>'VARIANT'))
   OR EXISTS(SELECT 1 FROM @a@."SourceIdentity" s WHERE s.game_code=game::@a@."GameCode" AND s.source='TCGCSV' AND s.target_kind='VARIANT' AND s.target_id=vid AND s.source_id<>external_variant)
   OR EXISTS(SELECT 1 FROM @a@."Printing" pr WHERE pr.id=pid AND (pr.card_id<>cid OR pr.set_code<>'TCGCSV-'||(p->>'group_id') OR pr.collector_number<>p->>'collector_number' OR pr.language<>'en' OR pr.is_promo<>promo OR pr.release_date IS NOT NULL OR pr.faces<>'[]'::jsonb))
   OR EXISTS(SELECT 1 FROM @a@."Variant" v WHERE v.id=vid AND (v.printing_id<>pid OR v.finish<>p->>'finish' OR v.language<>'en'))
  THEN reason:=coalesce(reason,'AMBIGUOUS_IDENTITY'); END IF;
  IF oldcard.id IS NOT NULL AND (oldcard.gameplay_fields->>'_observed_at')::timestamptz>observed THEN reason:=coalesce(reason,'OUT_OF_ORDER'); END IF;
  IF oldcard.id IS NOT NULL AND (oldcard.gameplay_fields->>'_observed_at')::timestamptz=observed AND (oldcard.name<>p->>'name' OR oldcard.gameplay_fields-'_observed_at'<>attrs) THEN reason:=coalesce(reason,'SOURCE_CONFLICT'); END IF;
  IF EXISTS(SELECT 1 FROM @a@."PricePoint" q WHERE
    (q.id=priceid OR (q.variant_id=vid AND q.source='TCGCSV' AND q.currency='USD' AND q.quote_type='MARKET' AND q.as_of=observed))
    AND (q.id<>priceid OR q.variant_id<>vid OR q.source<>'TCGCSV' OR q.currency<>'USD' OR q.quote_type<>'MARKET' OR q.source_scope<>'FINISH' OR q.as_of<>observed OR q.value_cents IS DISTINCT FROM (p->>'market_price_cents')::bigint))
  THEN reason:=coalesce(reason,'PRICE_CONFLICT'); END IF;
  IF reason IS NOT NULL THEN
   qid:=overlay(overlay(pg_catalog.md5(pg_catalog.jsonb_build_array('TCGCSV',game,external_variant,page->>'snapshot_version',reason)::text) placing '3' from 13 for 1) placing '8' from 17 for 1)::uuid;
   IF NOT EXISTS(SELECT 1 FROM @a@."Quarantine" WHERE id=qid) THEN
    PERFORM @a@.ingestion_insert_v1('Quarantine',pg_catalog.jsonb_build_object('id',qid,'game_code',game,'source','TCGCSV','source_id',external_variant,'reason',reason,'payload_ref','sha256:'||pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p::text,'UTF8')),'hex'),'mapping_version','tcgcsv-v1','created_at',v_now));
   END IF;
   quarantined:=quarantined+1; CONTINUE;
  END IF;
  attrs:=attrs||pg_catalog.jsonb_build_object('_observed_at',pg_catalog.to_char(observed AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'));
  IF oldcard.id IS NULL THEN
   PERFORM @a@.ingestion_insert_v1('Card',pg_catalog.jsonb_build_object('id',cid,'game_code',game,'name',p->>'name','gameplay_fields',attrs));
  ELSIF oldcard.gameplay_fields<>attrs OR oldcard.name<>p->>'name' THEN
   tuple:=pg_catalog.to_jsonb(oldcard)||pg_catalog.jsonb_build_object('gameplay_fields',attrs,'name',p->>'name');
   INSERT INTO @g@.ticket VALUES(c.xid,'Card','UPDATE',tuple);
   UPDATE @a@."Card" SET gameplay_fields=attrs,name=p->>'name' WHERE id=cid;
  END IF;
  IF NOT EXISTS(SELECT 1 FROM @a@."Printing" WHERE id=pid) THEN
   PERFORM @a@.ingestion_insert_v1('Printing',pg_catalog.jsonb_build_object('id',pid,'card_id',cid,'set_code','TCGCSV-'||(p->>'group_id'),'collector_number',p->>'collector_number','language','en','release_date',NULL,'is_promo',promo,'faces','[]'::jsonb));
  END IF;
  IF NOT EXISTS(SELECT 1 FROM @a@."Variant" WHERE id=vid) THEN PERFORM @a@.ingestion_insert_v1('Variant',pg_catalog.jsonb_build_object('id',vid,'printing_id',pid,'finish',p->>'finish','language','en')); END IF;
  IF identity.target_id IS NULL THEN PERFORM @a@.ingestion_insert_v1('SourceIdentity',pg_catalog.jsonb_build_object('game_code',game,'source','TCGCSV','source_id',external_variant,'target_kind','VARIANT','target_id',vid)); END IF;
  IF NOT EXISTS(SELECT 1 FROM @a@."PricePoint" WHERE id=priceid) THEN
   PERFORM @a@.ingestion_insert_v1('PricePoint',pg_catalog.jsonb_build_object('id',priceid,'variant_id',vid,'source','TCGCSV','currency','USD','quote_type','MARKET','source_scope','FINISH','value_cents',p->'market_price_cents','as_of',observed,'ingested_at',v_now));
  END IF;
  accepted:=accepted+1;
 END LOOP;
 -- No arbitrary failure/receipt mutation; exact existing one-use tickets seal
 -- the append-only observations and the resumable worker checkpoint together.
 w.cursor:=page->>'cursor'; w.attempted_count:=w.attempted_count+pg_catalog.jsonb_array_length(page->'rows');
 w.accepted_count:=w.accepted_count+accepted; w.quarantine_count:=w.quarantine_count+quarantined;
 w.snapshot_version:=page->>'snapshot_version'; w.mapping_version:='tcgcsv-v1'; w.code_version:='TCGCSV-v1'; w.retries:=0; w.last_error:=NULL;
 INSERT INTO @g@.ticket VALUES(c.xid,'WorkerJob','UPDATE',pg_catalog.to_jsonb(w));
 UPDATE @a@."WorkerJob" SET cursor=w.cursor,attempted_count=w.attempted_count,accepted_count=w.accepted_count,quarantine_count=w.quarantine_count,snapshot_version=w.snapshot_version,mapping_version=w.mapping_version,code_version=w.code_version,retries=w.retries,last_error=w.last_error WHERE id=jid;
 INSERT INTO @a@."MutationReceipt"(id,principal_id,command,client_key,payload_hash,resource_kind,resource_id,result_version,outcome) VALUES(rid,c.principal,c.command,c.client_key,c.payload_hash,'WorkerJob',jid,w.attempted_count,'ACCEPTED');
 PERFORM @a@.seal_ingestion_v1(rid);
 RETURN pg_catalog.jsonb_build_object('receipt_id',rid,'source','TCGCSV','synthetic',false);
END $fn$;
REVOKE ALL ON FUNCTION @a@.ingest_tcgcsv_page_v1(uuid,uuid,bigint,jsonb) FROM PUBLIC;
$ddl$,'@a@',a),'@g@',g);
END $install$;
COMMIT;
