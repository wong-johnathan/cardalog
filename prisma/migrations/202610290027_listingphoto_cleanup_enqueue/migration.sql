-- F3: durable opaque cleanup intent for ordinary saved-photo removals.
-- 025 remains frozen; 026 remains position-uniqueness timing only.
BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='30s';
-- Install the enqueue/delete and authorization boundary against one stable
-- photo/queue catalogue. A timeout aborts the whole transactional migration.
LOCK TABLE "ListingPhoto", "PhysicalCleanupQueue" IN ACCESS EXCLUSIVE MODE;
CREATE TABLE "PhysicalCleanupReplayAudit" (
 request_id uuid PRIMARY KEY, queue_id uuid NOT NULL REFERENCES "PhysicalCleanupQueue"(id),
 prior_fence bigint NOT NULL, replay_fence bigint NOT NULL, run_id uuid NOT NULL,
 actor text NOT NULL, reason text NOT NULL CHECK(reason IN ('ADAPTER_RECOVERED','INVENTORY_RECONCILED','FALSE_INVARIANT_CORRECTED')),
 replayed_at timestamptz(6) NOT NULL, transaction_id xid8 NOT NULL,
 UNIQUE(queue_id,replay_fence), CHECK(replay_fence=prior_fence+1));
REVOKE ALL ON "PhysicalCleanupReplayAudit" FROM PUBLIC;
DO $trigger$
BEGIN
 EXECUTE format('CREATE TRIGGER guard_admit BEFORE INSERT OR UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION %I.admit_v1()','PhysicalCleanupReplayAudit',current_schema()||'_guard');
 CREATE TRIGGER immutable_evidence BEFORE UPDATE OR DELETE ON "PhysicalCleanupReplayAudit" FOR EACH ROW EXECUTE FUNCTION immutable_evidence();
END $trigger$;
DO $install$
DECLARE a text:=pg_catalog.quote_ident(current_schema());g text:=pg_catalog.quote_ident(current_schema()||'_guard');installed integer;predecessor integer;
BEGIN
 SELECT count(*) INTO predecessor
 FROM pg_catalog.pg_constraint con
 JOIN pg_catalog.pg_index i ON i.indexrelid=con.conindid
 JOIN pg_catalog.pg_class ir ON ir.oid=i.indexrelid
 JOIN pg_catalog.pg_am am ON am.oid=ir.relam
 WHERE con.conrelid='"ListingPhoto"'::regclass
  AND con.conname='ListingPhoto_listing_id_position_key' AND con.contype='u'
  AND con.condeferrable AND NOT con.condeferred AND con.convalidated
  AND i.indisunique AND i.indisvalid AND i.indisready AND NOT i.indimmediate
  AND am.amname='btree' AND i.indexprs IS NULL AND i.indpred IS NULL
  AND i.indnkeyatts=2 AND i.indnatts=2
  AND ARRAY(SELECT att.attname::text FROM unnest(i.indkey::smallint[]) WITH ORDINALITY k(attnum,ordinal)
    JOIN pg_catalog.pg_attribute att ON att.attrelid=i.indrelid AND att.attnum=k.attnum
    WHERE k.ordinal<=i.indnkeyatts ORDER BY k.ordinal)=ARRAY['listing_id','position']::text[];
 IF predecessor<>1 THEN RAISE EXCEPTION '027 predecessor 026 mismatch'; END IF;
 IF pg_catalog.to_regclass('"PhysicalCleanupQueue"') IS NULL THEN RAISE EXCEPTION '027 predecessor 025 mismatch'; END IF;
 IF pg_catalog.to_regclass('"_prisma_migrations"') IS NOT NULL THEN
  EXECUTE 'SELECT count(*) FROM "_prisma_migrations" WHERE (migration_name,checksum) IN (($1,$2),($3,$4)) AND finished_at IS NOT NULL AND rolled_back_at IS NULL'
   INTO installed USING '202610290025_deletion_compaction','710eb814a55e153df202416caf40ffbd7a7d1b5938138e85c102d4ebda1adad0','202610290026_listingphoto_position_deferrable','24c31b8e9251897bea6c6ad8a7f941c8f032f7a1699ed1583e569e0d91f03b91';
  IF installed<>2 THEN RAISE EXCEPTION '027 predecessor ledger mismatch'; END IF;
 END IF;
 EXECUTE pg_catalog.replace(pg_catalog.replace($ddl$
 CREATE OR REPLACE FUNCTION @a@.deletion_ticket_v1(rel text,op text,before_row jsonb,after_row jsonb) RETURNS boolean
 LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
 BEGIN
  RETURN EXISTS(SELECT 1 FROM @g@.deletion_context c
   WHERE c.xid=pg_catalog.pg_current_xact_id() AND c.backend=pg_catalog.pg_backend_pid() AND c.login=session_user
    AND c.relation_name=rel AND c.operation=op AND c.before_row IS NOT DISTINCT FROM deletion_ticket_v1.before_row AND c.after_row IS NOT DISTINCT FROM deletion_ticket_v1.after_row
    AND ((c.phase='REQUESTED' AND c.fence=0 AND c.run_id IS NULL AND rel='DeletionRecord' AND op='INSERT'
      AND deletion_ticket_v1.after_row->>'subject_id'=c.subject_id::text AND deletion_ticket_v1.after_row->>'phase'='REQUESTED')
     OR (c.phase='CLEANUP_QUEUE' AND rel='PhysicalCleanupQueue' AND op='UPDATE'
       AND (EXISTS(SELECT 1 FROM @g@.command WHERE login=session_user AND command='RetentionSweep.v1' AND recipe='SUBJECT_EFFECT' AND revision=1)
        OR (EXISTS(SELECT 1 FROM @g@.command WHERE login=session_user AND command='PhysicalCleanupReplay.v1' AND recipe='SUBJECT_EFFECT' AND revision=1)
         AND EXISTS(SELECT 1 FROM @a@."PhysicalCleanupReplayAudit" x WHERE x.queue_id=(deletion_ticket_v1.after_row->>'id')::uuid
          AND x.run_id=c.run_id AND x.replay_fence=c.fence AND x.actor=session_user))))
     OR (c.phase='OBJECT_CLEANUP_REPLAY' AND EXISTS(SELECT 1 FROM @g@.command WHERE login=session_user AND command='PhysicalCleanupReplay.v1' AND recipe='SUBJECT_EFFECT' AND revision=1)
       AND ((rel='PhysicalCleanupQueue' AND op='UPDATE'
         AND deletion_ticket_v1.before_row->>'id'=c.proposal->>'queue_id' AND deletion_ticket_v1.before_row->>'state'='QUARANTINED'
         AND deletion_ticket_v1.after_row->>'state'='RUNNING' AND deletion_ticket_v1.after_row->>'run_id'=c.run_id::text
         AND (deletion_ticket_v1.after_row->>'fence')::bigint=c.fence AND (deletion_ticket_v1.after_row->>'attempts')::integer=5
         AND deletion_ticket_v1.after_row->>'opaque_ref'=deletion_ticket_v1.before_row->>'opaque_ref')
        OR (rel='PhysicalCleanupReplayAudit' AND op='INSERT' AND deletion_ticket_v1.before_row IS NULL
         AND deletion_ticket_v1.after_row->>'queue_id'=c.proposal->>'queue_id' AND deletion_ticket_v1.after_row->>'run_id'=c.run_id::text
         AND (deletion_ticket_v1.after_row->>'replay_fence')::bigint=c.fence AND deletion_ticket_v1.after_row->>'actor'=session_user)))
     OR (c.phase='PHOTO_OBJECT_RETIRE' AND c.fence=0 AND c.run_id IS NULL
      AND EXISTS(SELECT 1 FROM @g@.command WHERE login=session_user AND command='ListingPhotosSave.v1' AND recipe='LISTING' AND revision=1)
      AND ((rel='PhysicalCleanupQueue' AND op='INSERT' AND deletion_ticket_v1.before_row IS NULL
        AND deletion_ticket_v1.after_row->>'kind'='OBJECT' AND deletion_ticket_v1.after_row->>'opaque_ref'=c.proposal->>'photo_id'
        AND deletion_ticket_v1.after_row->>'state'='PENDING' AND (deletion_ticket_v1.after_row->>'fence')::bigint=0 AND (deletion_ticket_v1.after_row->>'attempts')::integer=0
        AND deletion_ticket_v1.after_row->>'run_id' IS NULL AND deletion_ticket_v1.after_row->>'lease_until' IS NULL AND deletion_ticket_v1.after_row->>'last_error' IS NULL)
       OR (rel='ListingPhoto' AND op='DELETE' AND deletion_ticket_v1.after_row IS NULL
        AND deletion_ticket_v1.before_row->>'id'=c.proposal->>'photo_id' AND deletion_ticket_v1.before_row->>'listing_id'=c.proposal->>'listing_id'
        AND deletion_ticket_v1.before_row->>'finalized_at' IS NOT NULL)))
     OR (c.phase='DELETION_REPLAY' AND rel='DeletionRecord' AND op='UPDATE'
       AND deletion_ticket_v1.before_row->>'subject_id'=c.subject_id::text
       AND deletion_ticket_v1.before_row->>'run_id'=c.run_id::text AND (deletion_ticket_v1.before_row->>'fence')::bigint=c.fence
       AND deletion_ticket_v1.before_row->>'failure_status' IN ('QUARANTINED','RETRY_EXHAUSTED')
       AND EXISTS(SELECT 1 FROM @g@.command WHERE login=session_user AND command='DeletionReplay.v1' AND recipe='SUBJECT_EFFECT' AND revision=1))
     OR (c.phase IN ('RETENTION_READ','RETENTION_JOURNAL','RETENTION_INVENTORY','RETENTION_PURGE','RESTORE_SUPPRESSION')
       AND EXISTS(SELECT 1 FROM @g@.command WHERE login=session_user AND command=CASE c.phase WHEN 'RETENTION_READ' THEN 'RetentionRead.v1' WHEN 'RETENTION_JOURNAL' THEN 'RetentionJournal.v1' WHEN 'RETENTION_INVENTORY' THEN 'RetentionInventory.v1' WHEN 'RESTORE_SUPPRESSION' THEN 'RestoreSuppression.v1' ELSE 'RetentionSweep.v1' END AND recipe='SUBJECT_EFFECT' AND revision=1)
       AND ((c.phase='RETENTION_READ' AND rel='RetentionReadAudit' AND op='INSERT')
        OR (c.phase='RETENTION_JOURNAL' AND rel='FinalizationJournalEvent' AND op='UPDATE')
        OR (c.phase='RETENTION_INVENTORY' AND rel IN ('RetentionInventory','RetentionInventorySeal'))
        OR (c.phase='RETENTION_PURGE' AND ((rel IN ('RetainedEvidence','DeletionEnvelope') AND op='DELETE') OR (rel='PhysicalCleanupQueue' AND op='INSERT') OR (rel='DeletionRecord' AND op='UPDATE')))
        OR (c.phase='RESTORE_SUPPRESSION' AND rel IN ('RestoreSuppression','DeletionRecord','User','Session','AuthToken','UserProfile','ShareSetting','PreferredGame'))))
     OR (c.phase='DETACHED_ACK' AND EXISTS(SELECT 1 FROM @g@.command WHERE login=session_user AND command='MessageRead.v1' AND recipe='MESSAGE' AND revision=1)
       AND ((rel='CounterpartReadWatermark' AND op IN ('INSERT','UPDATE') AND (deletion_ticket_v1.after_row->>'owner_id')::uuid=c.subject_id AND deletion_ticket_v1.after_row->'conversation_id'=c.proposal->'conversation_id')
        OR (rel='MutationPrincipal' AND op='INSERT' AND (deletion_ticket_v1.after_row->>'user_id')::uuid=c.subject_id AND deletion_ticket_v1.after_row->>'kind'='USER')
        OR (rel='MutationReceipt' AND op='INSERT' AND deletion_ticket_v1.after_row->>'command'='MessageRead.v1' AND deletion_ticket_v1.after_row->>'resource_kind'='CounterpartReadWatermark' AND deletion_ticket_v1.after_row->'resource_id'=c.proposal->'conversation_id')))
     OR EXISTS(SELECT 1 FROM @a@."DeletionRecord" d WHERE d.subject_id=c.subject_id AND d.run_id=c.run_id AND d.fence=c.fence
       AND d.phase=c.phase AND d.failure_status IS NULL AND d.lease_until>pg_catalog.clock_timestamp())));
 END $fn$;
 CREATE FUNCTION @a@.listing_photo_remove_enqueue_v1(listing uuid,photo_ids uuid[]) RETURNS integer
 LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
 DECLARE c @g@.context;r @a@."ListingPhoto";qid uuid;n integer:=0;queue_row jsonb;
 BEGIN
  IF listing IS NULL OR photo_ids IS NULL OR cardinality(photo_ids)>15 OR EXISTS(SELECT 1 FROM unnest(photo_ids) x WHERE x IS NULL)
   OR (SELECT count(*) FROM unnest(photo_ids)x)<>(SELECT count(DISTINCT x) FROM unnest(photo_ids)x) THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='PHOTO_REMOVE_INPUT'; END IF;
  SELECT * INTO c FROM @g@.context WHERE xid=pg_catalog.pg_current_xact_id() AND backend=pg_catalog.pg_backend_pid() AND login=session_user;
  IF c.xid IS NULL OR c.command<>'ListingPhotosSave.v1' OR c.recipe<>'LISTING' OR c.phase<>'READY'
   OR EXISTS(SELECT 1 FROM @g@.deletion_context WHERE xid=pg_catalog.pg_current_xact_id())
   OR NOT EXISTS(SELECT 1 FROM @g@.command WHERE login=session_user AND command='ListingPhotosSave.v1' AND recipe='LISTING' AND revision=1)
   OR NOT EXISTS(SELECT 1 FROM @g@.member_row WHERE xid=c.xid AND relation_name='Listing' AND id=listing) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='PHOTO_OBJECT_RETIRE_DENIED'; END IF;
  IF (SELECT count(*) FROM @a@."ListingPhoto" WHERE id=ANY(photo_ids) AND listing_id=listing AND finalized_at IS NOT NULL)<>cardinality(photo_ids) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='PHOTO_OBJECT_RETIRE_DENIED'; END IF;
  FOR r IN SELECT * FROM @a@."ListingPhoto" WHERE id=ANY(photo_ids) ORDER BY id FOR UPDATE LOOP
   qid:=pg_catalog.gen_random_uuid();
   INSERT INTO @g@.deletion_context(xid,backend,login,subject_id,fence,phase,proposal)
    VALUES(pg_catalog.pg_current_xact_id(),pg_catalog.pg_backend_pid(),session_user,c.actor,0,'PHOTO_OBJECT_RETIRE',pg_catalog.jsonb_build_object('listing_id',listing,'photo_id',r.id));
   queue_row:=pg_catalog.jsonb_build_object('id',qid,'kind','OBJECT','opaque_ref',r.id::text,'cutoff',pg_catalog.clock_timestamp(),'state','PENDING','next_attempt',pg_catalog.clock_timestamp(),'run_id',NULL,'lease_until',NULL,'fence',0,'attempts',0,'last_error',NULL);
   PERFORM @a@.deletion_write_v1('PhysicalCleanupQueue',NULL,queue_row);
   PERFORM @a@.deletion_write_v1('ListingPhoto',pg_catalog.to_jsonb(r),NULL);
   DELETE FROM @g@.deletion_context WHERE xid=pg_catalog.pg_current_xact_id();
   n:=n+1;
  END LOOP;
  RETURN n;
 END $fn$;
 CREATE FUNCTION @a@.retention_authorize_object_cleanup_v1(id uuid,run uuid,f bigint) RETURNS text
 LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
 DECLARE ref text;
 BEGIN
  IF id IS NULL OR run IS NULL OR f IS NULL OR pg_catalog.current_setting('transaction_isolation')<>'read committed'
   OR EXISTS(SELECT 1 FROM @g@.context WHERE xid=pg_catalog.pg_current_xact_id())
   OR EXISTS(SELECT 1 FROM @g@.deletion_context WHERE xid=pg_catalog.pg_current_xact_id())
   OR NOT (EXISTS(SELECT 1 FROM @g@.command WHERE login=session_user AND command='RetentionSweep.v1' AND recipe='SUBJECT_EFFECT' AND revision=1)
    OR (EXISTS(SELECT 1 FROM @g@.command WHERE login=session_user AND command='PhysicalCleanupReplay.v1' AND recipe='SUBJECT_EFFECT' AND revision=1)
     AND EXISTS(SELECT 1 FROM @a@."PhysicalCleanupReplayAudit" x WHERE x.queue_id=id AND x.run_id=run AND x.replay_fence=f AND x.actor=session_user)))
  THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='OBJECT_CLEANUP_NOT_AUTHORIZED'; END IF;
  SELECT q.opaque_ref INTO ref FROM @a@."PhysicalCleanupQueue" q WHERE q.id=retention_authorize_object_cleanup_v1.id
   AND q.kind='OBJECT' AND q.state='RUNNING' AND q.run_id=run AND q.fence=f AND q.lease_until>pg_catalog.clock_timestamp()
   AND CASE WHEN q.opaque_ref~'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN q.opaque_ref=(q.opaque_ref::uuid)::text ELSE false END
   AND NOT EXISTS(SELECT 1 FROM @a@."ListingPhoto" p WHERE p.id=q.opaque_ref::uuid);
  IF ref IS NULL THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='OBJECT_CLEANUP_NOT_AUTHORIZED'; END IF;
  RETURN ref;
  END $fn$;
  CREATE OR REPLACE FUNCTION @a@.deletion_write_v1(rel text,before_row jsonb,after_row jsonb) RETURNS void
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
  DECLARE cols text;changed integer;op text;
  BEGIN
   IF NOT EXISTS(SELECT 1 FROM @g@.deletion_context WHERE xid=pg_catalog.pg_current_xact_id() AND backend=pg_catalog.pg_backend_pid() AND login=session_user AND relation_name IS NULL)
    OR rel NOT IN ('DeletionRecord','User','Session','AuthToken','UserProfile','ShareSetting','PreferredGame','KeepOverride','VariantPolicy',
     'CounterpartAcquisition','CounterpartBusiness','CounterpartConversation','CounterpartMessage','CounterpartReadWatermark',
     'DeletionEnvelope','FinalizationJournalEvent','RetainedEvidence','PhysicalCleanupQueue','PhysicalCleanupReplayAudit','RetentionReadAudit','RetentionInventory','RetentionInventorySeal','RestoreSuppression',
     'Listing','ListingPhoto','PhotoUpload','Lot','CostCorrection','FinancialCorrection','LedgerEntry','Reservation','ReservationRevision','ReservationAllocation',
     'Transfer','SaleAllocation','StockAdjustment','StockAdjustmentAllocation','StockVersion','Review','Reference','Report','ModerationAction','Conversation','Message','ReadWatermark','MutationReceipt','Outbox','MutationPrincipal')
    OR (before_row IS NULL AND after_row IS NULL) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='deletion write denied'; END IF;
   op:=CASE WHEN before_row IS NULL THEN 'INSERT' WHEN after_row IS NULL THEN 'DELETE' ELSE 'UPDATE' END;
   UPDATE @g@.deletion_context SET relation_name=rel,operation=op,before_row=deletion_write_v1.before_row,after_row=deletion_write_v1.after_row WHERE xid=pg_catalog.pg_current_xact_id();
   IF op='DELETE' THEN EXECUTE pg_catalog.format('DELETE FROM @a@.%I row WHERE to_jsonb(row)=$1',rel) USING before_row;
   ELSIF op='INSERT' THEN EXECUTE pg_catalog.format('INSERT INTO @a@.%I SELECT (jsonb_populate_record(NULL::@a@.%I,$1)).*',rel,rel) USING after_row;
   ELSE
    SELECT pg_catalog.string_agg(pg_catalog.format('%I=(jsonb_populate_record(NULL::@a@.%I,$2)).%I',attname,rel,attname),',') INTO cols
     FROM pg_catalog.pg_attribute WHERE attrelid=pg_catalog.to_regclass('@a@.'||pg_catalog.quote_ident(rel)) AND attnum>0 AND NOT attisdropped;
    EXECUTE pg_catalog.format('UPDATE @a@.%I row SET %s WHERE to_jsonb(row)=$1',rel,cols) USING before_row,after_row;
   END IF;
   GET DIAGNOSTICS changed=ROW_COUNT;
   IF changed<>1 THEN RAISE EXCEPTION USING ERRCODE='40001',MESSAGE='deletion effect changed'; END IF;
   UPDATE @g@.deletion_context SET relation_name=NULL,operation=NULL,before_row=NULL,after_row=NULL WHERE xid=pg_catalog.pg_current_xact_id();
  END $fn$;
  CREATE FUNCTION @a@.retention_replay_object_cleanup_v1(id uuid,expected_fence bigint,request_id uuid,reason text) RETURNS jsonb
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
  DECLARE v @a@."PhysicalCleanupQueue"; prior @a@."PhysicalCleanupReplayAudit"; row jsonb;audit_row jsonb;new_run uuid:=pg_catalog.gen_random_uuid();new_fence bigint;
  BEGIN
  IF id IS NULL OR expected_fence IS NULL OR request_id IS NULL OR reason NOT IN ('ADAPTER_RECOVERED','INVENTORY_RECONCILED','FALSE_INVARIANT_CORRECTED')
   OR pg_catalog.current_setting('transaction_isolation')<>'read committed'
   OR EXISTS(SELECT 1 FROM @g@.context WHERE xid=pg_catalog.pg_current_xact_id()) OR EXISTS(SELECT 1 FROM @g@.deletion_context WHERE xid=pg_catalog.pg_current_xact_id())
   OR NOT EXISTS(SELECT 1 FROM @g@.command WHERE login=session_user AND command='PhysicalCleanupReplay.v1' AND recipe='SUBJECT_EFFECT' AND revision=1)
  THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='OBJECT_CLEANUP_NOT_AUTHORIZED'; END IF;
  SELECT * INTO prior FROM @a@."PhysicalCleanupReplayAudit" WHERE "PhysicalCleanupReplayAudit".request_id=retention_replay_object_cleanup_v1.request_id;
  IF FOUND THEN
   SELECT * INTO v FROM @a@."PhysicalCleanupQueue" WHERE "PhysicalCleanupQueue".id=prior.queue_id;
   IF prior.queue_id=id AND prior.prior_fence=expected_fence AND prior.reason=retention_replay_object_cleanup_v1.reason
    AND v.state='RUNNING' AND v.run_id=prior.run_id AND v.fence=prior.replay_fence AND v.lease_until>pg_catalog.clock_timestamp()
   THEN RETURN pg_catalog.to_jsonb(v)||pg_catalog.jsonb_build_object('fence',v.fence::text); END IF;
   RAISE EXCEPTION USING ERRCODE='40001',MESSAGE='STALE_CLEANUP_REPLAY';
  END IF;
  SELECT * INTO v FROM @a@."PhysicalCleanupQueue" WHERE "PhysicalCleanupQueue".id=retention_replay_object_cleanup_v1.id FOR UPDATE;
  IF NOT FOUND OR v.kind<>'OBJECT' OR v.state<>'QUARANTINED' OR v.fence<>expected_fence OR v.run_id IS NOT NULL OR v.lease_until IS NOT NULL OR v.attempts<>5
   OR v.last_error NOT IN ('TRANSIENT','UNAVAILABLE','INVARIANT_FAILURE')
   OR NOT (v.opaque_ref~'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$') OR v.opaque_ref<>(v.opaque_ref::uuid)::text
   OR EXISTS(SELECT 1 FROM @a@."ListingPhoto" p WHERE p.id=v.opaque_ref::uuid)
  THEN RAISE EXCEPTION USING ERRCODE='40001',MESSAGE='STALE_CLEANUP_REPLAY'; END IF;
  new_fence:=v.fence+1;
  row:=pg_catalog.to_jsonb(v)||pg_catalog.jsonb_build_object('state','RUNNING','run_id',new_run,'fence',new_fence,'lease_until',pg_catalog.clock_timestamp()+interval '60 seconds');
  audit_row:=pg_catalog.jsonb_build_object('request_id',request_id,'queue_id',id,'prior_fence',v.fence,'replay_fence',new_fence,'run_id',new_run,'actor',session_user,'reason',reason,'replayed_at',pg_catalog.clock_timestamp(),'transaction_id',pg_catalog.pg_current_xact_id());
  INSERT INTO @g@.deletion_context(xid,backend,login,subject_id,run_id,fence,phase,proposal)
   VALUES(pg_catalog.pg_current_xact_id(),pg_catalog.pg_backend_pid(),session_user,pg_catalog.gen_random_uuid(),new_run,new_fence,'OBJECT_CLEANUP_REPLAY',pg_catalog.jsonb_build_object('queue_id',id));
  PERFORM @a@.deletion_write_v1('PhysicalCleanupQueue',pg_catalog.to_jsonb(v),row);
  PERFORM @a@.deletion_write_v1('PhysicalCleanupReplayAudit',NULL,audit_row);
  DELETE FROM @g@.deletion_context WHERE xid=pg_catalog.pg_current_xact_id();
  RETURN row||pg_catalog.jsonb_build_object('fence',new_fence::text);
  END $fn$;
  REVOKE ALL ON FUNCTION @a@.listing_photo_remove_enqueue_v1(uuid,uuid[]),@a@.retention_authorize_object_cleanup_v1(uuid,uuid,bigint),@a@.retention_replay_object_cleanup_v1(uuid,bigint,uuid,text) FROM PUBLIC;
 $ddl$,'@a@',a),'@g@',g);
END $install$;
DO $install$
DECLARE a text:=pg_catalog.quote_ident(current_schema());g text:=pg_catalog.quote_ident(current_schema()||'_guard');
BEGIN
 EXECUTE pg_catalog.replace(pg_catalog.replace($ddl$
 CREATE OR REPLACE FUNCTION @a@.retention_finish_cleanup_v1(id uuid,run uuid,f bigint,success boolean,code text) RETURNS void
 LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
 DECLARE v @a@."PhysicalCleanupQueue";row jsonb;replay boolean;
 BEGIN
  replay:=EXISTS(SELECT 1 FROM @g@.command WHERE login=session_user AND command='PhysicalCleanupReplay.v1' AND recipe='SUBJECT_EFFECT' AND revision=1)
   AND EXISTS(SELECT 1 FROM @a@."PhysicalCleanupReplayAudit" x WHERE x.queue_id=id AND x.run_id=run AND x.replay_fence=f AND x.actor=session_user);
  IF success IS NULL OR (NOT success AND (code IS NULL OR code NOT IN ('TRANSIENT','UNAVAILABLE','INVARIANT_FAILURE')))
   OR NOT (EXISTS(SELECT 1 FROM @g@.command WHERE login=session_user AND command='RetentionSweep.v1' AND recipe='SUBJECT_EFFECT' AND revision=1) OR replay)
   OR EXISTS(SELECT 1 FROM @g@.deletion_context WHERE xid=pg_catalog.pg_current_xact_id()) OR EXISTS(SELECT 1 FROM @g@.context WHERE xid=pg_catalog.pg_current_xact_id())
  THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='FORBIDDEN'; END IF;
  SELECT * INTO v FROM @a@."PhysicalCleanupQueue" q WHERE q.id=retention_finish_cleanup_v1.id FOR UPDATE;
  IF NOT FOUND OR v.state<>'RUNNING' OR v.run_id IS DISTINCT FROM run OR v.fence IS DISTINCT FROM f OR v.lease_until<=pg_catalog.clock_timestamp()
  THEN RAISE EXCEPTION USING ERRCODE='40001',MESSAGE='STALE_CLEANUP_FENCE'; END IF;
  INSERT INTO @g@.deletion_context(xid,backend,login,subject_id,run_id,fence,phase)
   VALUES(pg_catalog.pg_current_xact_id(),pg_catalog.pg_backend_pid(),session_user,pg_catalog.gen_random_uuid(),run,f,'CLEANUP_QUEUE');
  row:=pg_catalog.to_jsonb(v)||pg_catalog.jsonb_build_object('state',CASE WHEN success THEN 'DONE' WHEN code='INVARIANT_FAILURE' OR v.attempts>=5 THEN 'QUARANTINED' ELSE 'PENDING' END,
   'run_id',CASE WHEN NOT success AND (code='INVARIANT_FAILURE' OR v.attempts>=5) THEN NULL::uuid ELSE v.run_id END,
   'last_error',CASE WHEN success THEN NULL ELSE code END,'lease_until',NULL,'next_attempt',pg_catalog.clock_timestamp()+pg_catalog.make_interval(secs=>least(3600,30*power(2,v.attempts)*(0.5+random()))));
  PERFORM @a@.deletion_write_v1('PhysicalCleanupQueue',pg_catalog.to_jsonb(v),row);
  DELETE FROM @g@.deletion_context WHERE xid=pg_catalog.pg_current_xact_id();
 END $fn$;
 REVOKE ALL ON FUNCTION @a@.retention_finish_cleanup_v1(uuid,uuid,bigint,boolean,text) FROM PUBLIC;
 $ddl$,'@a@',a),'@g@',g);
END $install$;
COMMIT;
