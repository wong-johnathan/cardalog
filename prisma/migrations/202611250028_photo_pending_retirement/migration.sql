-- F3 R18: explicit owner retirement of one unfinished photo upload.
-- Accepted migrations 001-027 remain immutable; this is a forward-only delta.
BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='30s';
LOCK TABLE "ListingPhoto", "PhysicalCleanupQueue", "MutationReceipt" IN ACCESS EXCLUSIVE MODE;

DO $predecessor$
DECLARE installed integer;
BEGIN
 IF pg_catalog.to_regclass('"PhysicalCleanupPendingUploadBarrier"') IS NOT NULL THEN
  RAISE EXCEPTION '028 relation already allocated';
 END IF;
 IF pg_catalog.to_regclass('"_prisma_migrations"') IS NOT NULL THEN
  SELECT count(*) INTO installed FROM "_prisma_migrations"
   WHERE migration_name='202610290027_listingphoto_cleanup_enqueue'
    AND checksum='bce34eea3b85fac814926cd5ff48bcc51522f88234370fd2ca3190a40bf9063f'
    AND finished_at IS NOT NULL AND rolled_back_at IS NULL;
  IF installed<>1 THEN RAISE EXCEPTION '028 predecessor ledger mismatch'; END IF;
 END IF;
END $predecessor$;

CREATE TABLE "PhysicalCleanupPendingUploadBarrier" (
 queue_id uuid PRIMARY KEY REFERENCES "PhysicalCleanupQueue"(id) ON DELETE NO ACTION ON UPDATE NO ACTION,
 receipt_id uuid NOT NULL UNIQUE,
 not_before timestamptz(6) NOT NULL,
 verification_contract text NOT NULL CHECK(verification_contract='PENDING_UPLOAD_WRITERS_CLOSED_V1')
);
REVOKE ALL ON "PhysicalCleanupPendingUploadBarrier" FROM PUBLIC;
DO $triggers$
BEGIN
 EXECUTE format('CREATE TRIGGER guard_admit BEFORE INSERT OR UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION %I.admit_v1()','PhysicalCleanupPendingUploadBarrier',current_schema()||'_guard');
 CREATE TRIGGER immutable_evidence BEFORE UPDATE OR DELETE ON "PhysicalCleanupPendingUploadBarrier" FOR EACH ROW EXECUTE FUNCTION immutable_evidence();
END $triggers$;

DO $install$
DECLARE a text:=pg_catalog.quote_ident(current_schema());g text:=pg_catalog.quote_ident(current_schema()||'_guard');base text;
BEGIN
 EXECUTE pg_catalog.replace(pg_catalog.replace($ddl$
 CREATE FUNCTION @a@.listing_photo_reconcile_v1(actor uuid,session uuid,listing uuid,selection jsonb) RETURNS jsonb
 LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
 DECLARE result jsonb;ids uuid[];mutation jsonb;accepted jsonb;mutation_photo uuid;
 BEGIN
  IF actor IS NULL OR session IS NULL OR listing IS NULL OR selection IS NULL
   OR pg_catalog.current_setting('transaction_isolation')<>'read committed'
   OR NOT pg_catalog.current_setting('transaction_read_only')::boolean
   OR EXISTS(SELECT 1 FROM @g@.context WHERE xid=pg_catalog.pg_current_xact_id())
   OR EXISTS(SELECT 1 FROM @g@.deletion_context WHERE xid=pg_catalog.pg_current_xact_id())
   OR NOT EXISTS(SELECT 1 FROM @g@.command WHERE login=session_user AND command='ListingPhotoReconcile.v1' AND recipe='LISTING' AND revision=1)
   OR NOT (selection ? 'photo_ids') OR NOT (selection ? 'mutation') OR selection-(ARRAY['photo_ids','mutation'])<>'{}'::jsonb
   OR pg_catalog.jsonb_typeof(selection->'photo_ids')<>'array'
   OR jsonb_array_length(selection->'photo_ids')>15
  THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='PHOTO_RECONCILE_INPUT'; END IF;
  SELECT coalesce(array_agg(value::uuid),ARRAY[]::uuid[]) INTO ids FROM jsonb_array_elements_text(selection->'photo_ids') x(value);
  IF cardinality(ids)<>(SELECT count(DISTINCT x) FROM unnest(ids)x)
   OR ids IS DISTINCT FROM (SELECT coalesce(array_agg(x ORDER BY x),ARRAY[]::uuid[]) FROM unnest(ids)x)
  THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='PHOTO_RECONCILE_INPUT'; END IF;
  mutation:=selection->'mutation';
  IF mutation<>'null'::jsonb AND (mutation IS NULL OR pg_catalog.jsonb_typeof(mutation)<>'object' OR mutation-(ARRAY['command','idempotency_key'])<>'{}'::jsonb
   OR NOT (mutation ? 'command') OR NOT (mutation ? 'idempotency_key')
   OR pg_catalog.jsonb_typeof(mutation->'command')<>'string' OR pg_catalog.jsonb_typeof(mutation->'idempotency_key')<>'string'
   OR mutation->>'command' NOT IN ('ListingPhotoPresign.v1','ListingPhotoFinalize.v1','ListingPhotosSave.v1','ListingPhotoAbandon.v1')
   OR length(mutation->>'idempotency_key')<1 OR length(mutation->>'idempotency_key')>128)
  THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='PHOTO_RECONCILE_INPUT'; END IF;
  IF NOT EXISTS(SELECT 1 FROM @a@."Session" s JOIN @a@."User" u ON u.id=s.user_id
    WHERE s.id=session AND s.user_id=actor AND s.revoked_at IS NULL AND s.expires_at>pg_catalog.clock_timestamp() AND u.disabled_at IS NULL)
   OR NOT EXISTS(SELECT 1 FROM @a@."Listing" l WHERE l.id=listing AND l.seller_id=actor)
  THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='NOT_FOUND'; END IF;
  IF mutation<>'null'::jsonb THEN
   SELECT pg_catalog.jsonb_build_object('command',r.command,'resource_kind',r.resource_kind,'resource_id',r.resource_id,
     'result_version',r.result_version,'outcome',r.outcome),
    CASE WHEN r.command='ListingPhotoAbandon.v1' THEN q.opaque_ref::uuid
         WHEN r.command IN ('ListingPhotoPresign.v1','ListingPhotoFinalize.v1') THEN r.resource_id ELSE NULL END
    INTO accepted,mutation_photo
   FROM @a@."MutationPrincipal" p JOIN @a@."MutationReceipt" r ON r.principal_id=p.id
   LEFT JOIN @a@."PhysicalCleanupPendingUploadBarrier" b ON b.receipt_id=r.id
   LEFT JOIN @a@."PhysicalCleanupQueue" q ON q.id=b.queue_id
   WHERE p.user_id=actor AND r.command=mutation->>'command' AND r.client_key=mutation->>'idempotency_key'
    AND (r.resource_id=listing
      OR EXISTS(SELECT 1 FROM @a@."ListingPhoto" lp WHERE lp.id=r.resource_id AND lp.listing_id=listing)
      OR (r.command IN ('ListingPhotoPresign.v1','ListingPhotoFinalize.v1') AND EXISTS(
        SELECT 1 FROM @a@."PhysicalCleanupQueue" history_q
        JOIN @a@."PhysicalCleanupPendingUploadBarrier" history_b ON history_b.queue_id=history_q.id
        JOIN @a@."MutationReceipt" history_r ON history_r.id=history_b.receipt_id
        WHERE history_q.kind='OBJECT' AND history_q.opaque_ref=r.resource_id::text
          AND history_r.command='ListingPhotoAbandon.v1' AND history_r.resource_kind='Listing' AND history_r.resource_id=listing)));
  END IF;
  WITH l AS (SELECT id,version,status::text status FROM @a@."Listing" WHERE id=listing AND seller_id=actor),
  p AS (SELECT * FROM @a@."ListingPhoto" WHERE listing_id=listing),
  selected AS (SELECT x photo_id,CASE WHEN p.id IS NULL AND accepted IS NOT NULL AND mutation_photo=x AND accepted->>'command'='ListingPhotoAbandon.v1' THEN 'ABANDONED'
    WHEN p.id IS NULL THEN 'ABSENT' WHEN p.finalized_at IS NULL THEN 'PENDING' ELSE 'FINALIZED' END state
    FROM unnest(ids)x LEFT JOIN p ON p.id=x ORDER BY x)
  SELECT pg_catalog.jsonb_build_object('listing_id',l.id,'version',l.version,'status',l.status,
   'photos',coalesce((SELECT jsonb_agg(pg_catalog.jsonb_build_object('photo_id',p.id,'image_url','/api/photos/'||p.id::text,'position',p.position,'label',p.label) ORDER BY p.position,p.id) FROM p WHERE p.finalized_at IS NOT NULL),'[]'::jsonb),
   'pending',coalesce((SELECT jsonb_agg(pg_catalog.jsonb_build_object('photo_id',p.id,'position',p.position,'label',p.label,
     'expires_at',CASE WHEN p.upload_token_expires_at IS NULL THEN NULL ELSE pg_catalog.to_char(p.upload_token_expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') END,'state',CASE WHEN p.upload_revoked_at IS NOT NULL THEN 'REVOKED' WHEN p.upload_token_consumed_at IS NOT NULL OR p.upload_token_expires_at IS NULL THEN 'INVALID' WHEN p.upload_token_expires_at<=pg_catalog.statement_timestamp() THEN 'EXPIRED' ELSE 'ACTIVE' END,'bytes','UNOBSERVED') ORDER BY p.position,p.id) FROM p WHERE p.finalized_at IS NULL),'[]'::jsonb),
   'selected',coalesce((SELECT jsonb_agg(pg_catalog.jsonb_build_object('photo_id',photo_id,'state',state) ORDER BY photo_id) FROM selected),'[]'::jsonb),
   'capacity',pg_catalog.jsonb_build_object('limit',15,'occupied',(SELECT count(*) FROM p),'available',15-(SELECT count(*) FROM p)),
   'mutation',CASE WHEN mutation='null'::jsonb THEN NULL ELSE pg_catalog.jsonb_build_object('state',CASE WHEN accepted IS NULL THEN 'NOT_COMMITTED_OBSERVED' ELSE 'COMMITTED' END,'accepted',accepted,'photo_id',mutation_photo) END)
   INTO result FROM l;
  RETURN result;
 END $fn$;

 CREATE FUNCTION @a@.listing_photo_pending_retire_v1(listing uuid,photo uuid,expected_version bigint,session uuid) RETURNS uuid
 LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
 DECLARE c @g@.context;r @a@."ListingPhoto";qid uuid:=pg_catalog.gen_random_uuid();cancelled timestamptz:=pg_catalog.clock_timestamp();not_before timestamptz;queue_row jsonb;barrier_row jsonb;
 BEGIN
  SELECT * INTO c FROM @g@.context WHERE xid=pg_catalog.pg_current_xact_id() AND backend=pg_catalog.pg_backend_pid() AND login=session_user;
  IF listing IS NULL OR photo IS NULL OR expected_version IS NULL OR session IS NULL OR c.xid IS NULL
   OR c.command<>'ListingPhotoAbandon.v1' OR c.recipe<>'LISTING' OR c.phase<>'READY' OR c.actor<>c.owner_id
   OR NOT EXISTS(SELECT 1 FROM @g@.command WHERE login=session_user AND command='ListingPhotoAbandon.v1' AND recipe='LISTING' AND revision=1)
   OR NOT EXISTS(SELECT 1 FROM @g@.member_row WHERE xid=c.xid AND relation_name='Listing' AND id=listing)
   OR EXISTS(SELECT 1 FROM @g@.deletion_context WHERE xid=pg_catalog.pg_current_xact_id())
   OR NOT EXISTS(SELECT 1 FROM @a@."Session" s JOIN @a@."User" u ON u.id=s.user_id WHERE s.id=session AND s.user_id=c.actor AND s.revoked_at IS NULL AND s.expires_at>cancelled AND u.disabled_at IS NULL
      AND (u.google_sub IS NOT NULL OR EXISTS(SELECT 1 FROM @a@."AuthToken" t WHERE t.user_id=u.id AND t.kind='VERIFY' AND t.consumed_at IS NOT NULL)))
   OR NOT EXISTS(SELECT 1 FROM @a@."Listing" l WHERE l.id=listing AND l.seller_id=c.owner_id AND l.status='ACTIVE' AND l.version=expected_version)
  THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='PHOTO_PENDING_RETIRE_DENIED'; END IF;
  SELECT * INTO r FROM @a@."ListingPhoto" p WHERE p.id=photo AND p.listing_id=listing FOR UPDATE;
  IF NOT FOUND OR r.finalized_at IS NOT NULL OR r.upload_token_consumed_at IS NOT NULL THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='PHOTO_PENDING_RETIRE_DENIED'; END IF;
  not_before:=greatest(cancelled+interval '600 seconds',coalesce(r.upload_token_expires_at,cancelled+interval '600 seconds'));
  queue_row:=pg_catalog.jsonb_build_object('id',qid,'kind','OBJECT','opaque_ref',photo::text,'cutoff',cancelled,'state','PENDING','next_attempt',not_before,'run_id',NULL,'lease_until',NULL,'fence',0,'attempts',0,'last_error',NULL);
  barrier_row:=pg_catalog.jsonb_build_object('queue_id',qid,'receipt_id',c.proposed_receipt,'not_before',not_before,'verification_contract','PENDING_UPLOAD_WRITERS_CLOSED_V1');
  INSERT INTO @g@.deletion_context(xid,backend,login,subject_id,fence,phase,proposal)
   VALUES(pg_catalog.pg_current_xact_id(),pg_catalog.pg_backend_pid(),session_user,c.actor,0,'PHOTO_PENDING_RETIRE',pg_catalog.jsonb_build_object('listing_id',listing,'photo_id',photo,'queue_id',qid,'receipt_id',c.proposed_receipt));
  PERFORM @a@.deletion_write_v1('PhysicalCleanupQueue',NULL,queue_row);
  PERFORM @a@.deletion_write_v1('PhysicalCleanupPendingUploadBarrier',NULL,barrier_row);
  PERFORM @a@.deletion_write_v1('ListingPhoto',pg_catalog.to_jsonb(r),NULL);
  DELETE FROM @g@.deletion_context WHERE xid=pg_catalog.pg_current_xact_id();
  RETURN photo;
 END $fn$;

 CREATE FUNCTION @a@.retention_authorize_object_cleanup_v2(id uuid,run uuid,f bigint) RETURNS jsonb
 LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
 DECLARE q @a@."PhysicalCleanupQueue";b @a@."PhysicalCleanupPendingUploadBarrier";ref text;
 BEGIN
  IF id IS NULL OR run IS NULL OR f IS NULL OR pg_catalog.current_setting('transaction_isolation')<>'read committed'
   OR EXISTS(SELECT 1 FROM @g@.context WHERE xid=pg_catalog.pg_current_xact_id()) OR EXISTS(SELECT 1 FROM @g@.deletion_context WHERE xid=pg_catalog.pg_current_xact_id())
   OR NOT (EXISTS(SELECT 1 FROM @g@.command WHERE login=session_user AND command='RetentionSweep.v1' AND recipe='SUBJECT_EFFECT' AND revision=1)
    OR (EXISTS(SELECT 1 FROM @g@.command WHERE login=session_user AND command='PhysicalCleanupReplay.v1' AND recipe='SUBJECT_EFFECT' AND revision=1)
     AND EXISTS(SELECT 1 FROM @a@."PhysicalCleanupReplayAudit" x WHERE x.queue_id=id AND x.run_id=run AND x.replay_fence=f AND x.actor=session_user)))
  THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='OBJECT_CLEANUP_NOT_AUTHORIZED'; END IF;
  SELECT * INTO q FROM @a@."PhysicalCleanupQueue" WHERE "PhysicalCleanupQueue".id=retention_authorize_object_cleanup_v2.id
   AND kind='OBJECT' AND state='RUNNING' AND run_id=run AND fence=f AND lease_until>pg_catalog.clock_timestamp()
   AND opaque_ref~'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
   AND NOT EXISTS(SELECT 1 FROM @a@."ListingPhoto" p WHERE p.id=opaque_ref::uuid);
  IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='OBJECT_CLEANUP_NOT_AUTHORIZED'; END IF;
  SELECT * INTO b FROM @a@."PhysicalCleanupPendingUploadBarrier" WHERE queue_id=id;
  IF FOUND THEN
   IF b.verification_contract<>'PENDING_UPLOAD_WRITERS_CLOSED_V1' OR pg_catalog.clock_timestamp()<=b.not_before THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='OBJECT_CLEANUP_NOT_AUTHORIZED'; END IF;
   RETURN pg_catalog.jsonb_build_object('opaque_ref',q.opaque_ref,'cleanup_class','PENDING_UPLOAD','not_before',b.not_before);
  END IF;
  RETURN pg_catalog.jsonb_build_object('opaque_ref',q.opaque_ref,'cleanup_class','EXISTING_OBJECT','not_before',NULL);
 END $fn$;

 CREATE FUNCTION @a@.retention_finish_pending_upload_cleanup_verified_v1(id uuid,run uuid,f bigint) RETURNS void
 LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
 DECLARE v @a@."PhysicalCleanupQueue";b @a@."PhysicalCleanupPendingUploadBarrier";row jsonb;evidence jsonb;replay boolean;
 BEGIN
  replay:=EXISTS(SELECT 1 FROM @g@.command WHERE login=session_user AND command='PhysicalCleanupReplay.v1' AND recipe='SUBJECT_EFFECT' AND revision=1)
   AND EXISTS(SELECT 1 FROM @a@."PhysicalCleanupReplayAudit" x WHERE x.queue_id=id AND x.run_id=run AND x.replay_fence=f AND x.actor=session_user);
  IF id IS NULL OR run IS NULL OR f IS NULL OR NOT (EXISTS(SELECT 1 FROM @g@.command WHERE login=session_user AND command='RetentionSweep.v1' AND recipe='SUBJECT_EFFECT' AND revision=1) OR replay)
   OR EXISTS(SELECT 1 FROM @g@.deletion_context WHERE xid=pg_catalog.pg_current_xact_id()) OR EXISTS(SELECT 1 FROM @g@.context WHERE xid=pg_catalog.pg_current_xact_id())
  THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='FORBIDDEN'; END IF;
  SELECT * INTO v FROM @a@."PhysicalCleanupQueue" q WHERE q.id=retention_finish_pending_upload_cleanup_verified_v1.id FOR UPDATE;
  SELECT * INTO b FROM @a@."PhysicalCleanupPendingUploadBarrier" WHERE queue_id=id;
  IF v.id IS NULL OR b.queue_id IS NULL OR b.verification_contract<>'PENDING_UPLOAD_WRITERS_CLOSED_V1' OR pg_catalog.clock_timestamp()<=b.not_before
   OR v.kind<>'OBJECT' OR v.state<>'RUNNING' OR v.run_id IS DISTINCT FROM run OR v.fence IS DISTINCT FROM f OR v.lease_until IS NULL OR v.lease_until<=pg_catalog.clock_timestamp()
   OR NOT (v.opaque_ref~'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$') OR EXISTS(SELECT 1 FROM @a@."ListingPhoto" p WHERE p.id=v.opaque_ref::uuid)
  THEN RAISE EXCEPTION USING ERRCODE='40001',MESSAGE='STALE_CLEANUP_FENCE'; END IF;
  INSERT INTO @g@.deletion_context(xid,backend,login,subject_id,run_id,fence,phase,proposal)
   VALUES(pg_catalog.pg_current_xact_id(),pg_catalog.pg_backend_pid(),session_user,pg_catalog.gen_random_uuid(),run,f,'OBJECT_CLEANUP_VERIFIED_FINISH',pg_catalog.jsonb_build_object('queue_id',id));
  evidence:=pg_catalog.jsonb_build_object('queue_id',id,'run_id',run,'fence',f,'finished_at',pg_catalog.clock_timestamp(),'verification_contract','RUNNER_RECEIPT_V1');
  row:=pg_catalog.to_jsonb(v)||pg_catalog.jsonb_build_object('state','DONE','last_error',NULL,'lease_until',NULL,'next_attempt',pg_catalog.clock_timestamp());
  PERFORM @a@.deletion_write_v1('PhysicalCleanupObjectFinishEvidence',NULL,evidence);
  PERFORM @a@.deletion_write_v1('PhysicalCleanupQueue',pg_catalog.to_jsonb(v),row);
  DELETE FROM @g@.deletion_context WHERE xid=pg_catalog.pg_current_xact_id();
 END $fn$;
 REVOKE ALL ON FUNCTION @a@.listing_photo_reconcile_v1(uuid,uuid,uuid,jsonb),@a@.listing_photo_pending_retire_v1(uuid,uuid,bigint,uuid),@a@.retention_authorize_object_cleanup_v2(uuid,uuid,bigint),@a@.retention_finish_pending_upload_cleanup_verified_v1(uuid,uuid,bigint) FROM PUBLIC;
 $ddl$,'@a@',a),'@g@',g);

 -- Extend the exact deletion ticket with one pending-retirement bundle.
 SELECT pg_catalog.pg_get_functiondef(p.oid) INTO STRICT base FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
  WHERE n.nspname=current_schema() AND p.proname='deletion_ticket_v1' AND p.pronargs=4;
 IF pg_catalog.strpos(base,'OR (c.phase=''PHOTO_OBJECT_RETIRE''')=0 THEN RAISE EXCEPTION '028 ticket source mismatch'; END IF;
 base:=pg_catalog.replace(base,'OR (c.phase=''PHOTO_OBJECT_RETIRE''',
  'OR (c.phase=''PHOTO_PENDING_RETIRE'' AND c.fence=0 AND c.run_id IS NULL
    AND EXISTS(SELECT 1 FROM '||g||'.command WHERE login=session_user AND command=''ListingPhotoAbandon.v1'' AND recipe=''LISTING'' AND revision=1)
    AND ((rel=''PhysicalCleanupQueue'' AND op=''INSERT'' AND deletion_ticket_v1.before_row IS NULL AND deletion_ticket_v1.after_row->>''id''=c.proposal->>''queue_id'' AND deletion_ticket_v1.after_row->>''kind''=''OBJECT'' AND deletion_ticket_v1.after_row->>''opaque_ref''=c.proposal->>''photo_id'' AND deletion_ticket_v1.after_row->>''state''=''PENDING'' AND (deletion_ticket_v1.after_row->>''attempts'')::integer=0 AND (deletion_ticket_v1.after_row->>''fence'')::bigint=0 AND deletion_ticket_v1.after_row->>''run_id'' IS NULL AND deletion_ticket_v1.after_row->>''lease_until'' IS NULL AND deletion_ticket_v1.after_row->>''last_error'' IS NULL)
     OR (rel=''PhysicalCleanupPendingUploadBarrier'' AND op=''INSERT'' AND deletion_ticket_v1.before_row IS NULL AND deletion_ticket_v1.after_row->>''queue_id''=c.proposal->>''queue_id'' AND deletion_ticket_v1.after_row->>''receipt_id''=c.proposal->>''receipt_id'' AND deletion_ticket_v1.after_row->>''verification_contract''=''PENDING_UPLOAD_WRITERS_CLOSED_V1'')
     OR (rel=''ListingPhoto'' AND op=''DELETE'' AND deletion_ticket_v1.after_row IS NULL AND deletion_ticket_v1.before_row->>''id''=c.proposal->>''photo_id'' AND deletion_ticket_v1.before_row->>''listing_id''=c.proposal->>''listing_id'' AND deletion_ticket_v1.before_row->>''finalized_at'' IS NULL AND deletion_ticket_v1.before_row->>''upload_token_consumed_at'' IS NULL)))
   OR (c.phase=''PHOTO_OBJECT_RETIRE''');
 EXECUTE base;

 SELECT pg_catalog.pg_get_functiondef(p.oid) INTO STRICT base FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
  WHERE n.nspname=current_schema() AND p.proname='deletion_write_v1' AND p.pronargs=3;
 IF pg_catalog.strpos(base,'''PhysicalCleanupObjectFinishEvidence''')=0 THEN RAISE EXCEPTION '028 writer source mismatch'; END IF;
 base:=pg_catalog.replace(base,'''PhysicalCleanupObjectFinishEvidence''','''PhysicalCleanupObjectFinishEvidence'',''PhysicalCleanupPendingUploadBarrier''');
 EXECUTE base;

 -- Deny generic ListingPhoto writes for abandonment and reserve retired handles.
 SELECT pg_catalog.pg_get_functiondef(p.oid) INTO STRICT base FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
  WHERE n.nspname=current_schema()||'_guard' AND p.proname='admit_v1' AND p.pronargs=0;
 IF pg_catalog.strpos(base,'IF c.recipe=''LISTING'' AND TG_TABLE_NAME=''ListingPhoto'' AND c.phase=''READY'' THEN')=0 THEN RAISE EXCEPTION '028 guard source mismatch'; END IF;
 base:=pg_catalog.replace(base,'IF c.recipe=''LISTING'' AND TG_TABLE_NAME=''ListingPhoto'' AND c.phase=''READY'' THEN',
  'IF c.recipe=''LISTING'' AND TG_TABLE_NAME=''ListingPhoto'' AND c.phase=''READY'' AND c.command<>''ListingPhotoAbandon.v1'' THEN');
 base:=pg_catalog.replace(base,'IF NEW.id<>c.proposed_receipt OR NOT EXISTS',
  'IF (c.command=''ListingPhotoPresign.v1'' AND EXISTS (SELECT 1 FROM '||a||'."PhysicalCleanupQueue" q WHERE q.kind=''OBJECT'' AND q.opaque_ref=NEW.id::text)) OR NEW.id<>c.proposed_receipt OR NOT EXISTS');
 EXECUTE base;

 -- Add exact abandonment sealing before the ordinary LISTING cases.
 SELECT pg_catalog.pg_get_functiondef(p.oid) INTO STRICT base FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
  WHERE n.nspname=current_schema() AND p.proname='seal_domain_v1' AND p.pronargs=1;
 IF pg_catalog.strpos(base,'IF r.resource_kind=''ListingPhoto'' THEN')=0 THEN RAISE EXCEPTION '028 seal source mismatch'; END IF;
 base:=pg_catalog.replace(base,'IF r.resource_kind=''ListingPhoto'' THEN',
  'IF c.command=''ListingPhotoAbandon.v1'' THEN
    IF r.resource_kind<>''Listing'' OR r.outcome<>''ACCEPTED''
     OR NOT EXISTS(SELECT 1 FROM '||a||'."PhysicalCleanupPendingUploadBarrier" b JOIN '||a||'."PhysicalCleanupQueue" q ON q.id=b.queue_id WHERE b.receipt_id=$1 AND q.kind=''OBJECT'' AND q.opaque_ref::uuid<>r.resource_id AND q.state=''PENDING'')
     OR NOT EXISTS(SELECT 1 FROM '||a||'."Listing" l WHERE l.id=r.resource_id AND l.seller_id=c.owner_id AND l.variant_id=c.variant AND l.version=r.result_version)
     OR NOT EXISTS(SELECT 1 FROM '||a||'."StockVersion" s WHERE s.user_id=c.owner_id AND s.variant_id=c.variant AND s.version=c.initial_stock_version+1)
     OR (SELECT count(*) FROM '||g||'.effect_row e WHERE e.xid=c.xid AND e.relation_name=''Listing'')<>1
     OR (SELECT count(*) FROM '||g||'.effect_row e WHERE e.xid=c.xid AND e.relation_name=''ListingPhoto'')<>1
     OR EXISTS(SELECT 1 FROM '||a||'."ListingPhoto" p JOIN '||a||'."PhysicalCleanupQueue" q ON q.kind=''OBJECT'' AND q.opaque_ref=p.id::text JOIN '||a||'."PhysicalCleanupPendingUploadBarrier" b ON b.queue_id=q.id WHERE b.receipt_id=$1)
    THEN RAISE EXCEPTION USING ERRCODE=''23514'',MESSAGE=''mutation truth mismatch''; END IF;
   ELSIF r.resource_kind=''ListingPhoto'' THEN');
 EXECUTE base;

 -- Old worker paths must fail closed for marked jobs.  Keep the accepted 027
 -- bodies byte-for-byte except for one asserted predicate insertion each.
 SELECT pg_catalog.pg_get_functiondef(p.oid) INTO STRICT base FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
  WHERE n.nspname=current_schema() AND p.proname='retention_authorize_object_cleanup_v1' AND p.pronargs=3;
 IF pg_catalog.strpos(base,'PhysicalCleanupPendingUploadBarrier')<>0
   OR pg_catalog.strpos(base,'AND NOT EXISTS(SELECT 1 FROM '||a||'."ListingPhoto" p WHERE p.id=q.opaque_ref::uuid);')=0
 THEN RAISE EXCEPTION '028 legacy authorize source mismatch'; END IF;
 base:=pg_catalog.replace(base,
  'AND NOT EXISTS(SELECT 1 FROM '||a||'."ListingPhoto" p WHERE p.id=q.opaque_ref::uuid);',
  'AND NOT EXISTS(SELECT 1 FROM '||a||'."ListingPhoto" p WHERE p.id=q.opaque_ref::uuid) AND NOT EXISTS(SELECT 1 FROM '||a||'."PhysicalCleanupPendingUploadBarrier" b WHERE b.queue_id=q.id);');
 EXECUTE base;
 SELECT pg_catalog.pg_get_functiondef(p.oid) INTO STRICT base FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
  WHERE n.nspname=current_schema() AND p.proname='retention_finish_object_cleanup_verified_v1' AND p.pronargs=3;
 IF pg_catalog.strpos(base,'PhysicalCleanupPendingUploadBarrier')<>0
   OR pg_catalog.strpos(base,'OR EXISTS(SELECT 1 FROM '||a||'."ListingPhoto" p WHERE p.id=v.opaque_ref::uuid)')=0
 THEN RAISE EXCEPTION '028 legacy finish source mismatch'; END IF;
 base:=pg_catalog.replace(base,
  'OR EXISTS(SELECT 1 FROM '||a||'."ListingPhoto" p WHERE p.id=v.opaque_ref::uuid)',
  'OR EXISTS(SELECT 1 FROM '||a||'."ListingPhoto" p WHERE p.id=v.opaque_ref::uuid) OR EXISTS(SELECT 1 FROM '||a||'."PhysicalCleanupPendingUploadBarrier" b WHERE b.queue_id=v.id)');
 EXECUTE base;
END $install$;
COMMIT;
