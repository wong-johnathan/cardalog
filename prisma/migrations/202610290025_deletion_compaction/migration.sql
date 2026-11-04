-- B8 split/compaction. Historical migrations are deliberately unchanged.
BEGIN;
CREATE OR REPLACE VIEW "ReadableRetainedEvidence" WITH (security_barrier=true) AS
 SELECT e.* FROM "RetainedEvidence" e JOIN "DeletionRecord" d USING(subject_id)
 WHERE clock_timestamp()<e.purge_at AND clock_timestamp()<d.purge_at AND d.phase='DELETED_COMPLETE';
REVOKE ALL ON "RetainedEvidence", "ReadableRetainedEvidence" FROM PUBLIC;
ALTER TABLE "DeletionRecord"
 ADD COLUMN checkpoint_version bigint NOT NULL DEFAULT 0 CHECK(checkpoint_version>=0),
 ADD COLUMN reconciliation_digest text CHECK(reconciliation_digest ~ '^[0-9a-f]{64}$'),
 ADD COLUMN finalization_event_id uuid UNIQUE,
 ADD COLUMN failure_status text CHECK(failure_status IN ('QUARANTINED','RETRY_EXHAUSTED')),
 ADD COLUMN last_error text CHECK(last_error IN ('FINALIZATION_RECONCILIATION_REQUIRED','INVARIANT_FAILURE','AUTHORITY_UNAVAILABLE','TRANSIENT')),
 ADD COLUMN next_attempt timestamptz(6);
CREATE INDEX deletion_work ON "DeletionRecord"(phase,lease_until,subject_id);
ALTER TABLE "DeletionRecord" DROP CONSTRAINT "DeletionRecord_phase_check";
ALTER TABLE "DeletionRecord" ADD CONSTRAINT "DeletionRecord_phase_check"
 CHECK(phase IN ('DISABLED','REQUESTED','ACCESS_DISABLED','PROJECTING','RECONCILING','DELETED_COMPLETE','PURGED'));
CREATE TABLE "CounterpartAcquisition" (
 id uuid PRIMARY KEY, owner_id uuid NOT NULL REFERENCES "User", lot_id uuid NOT NULL UNIQUE REFERENCES "Lot" DEFERRABLE INITIALLY DEFERRED,
 variant_id uuid NOT NULL REFERENCES "Variant", condition "Condition" NOT NULL,
 acquired_at timestamptz(6) NOT NULL, fifo_tie_id uuid NOT NULL,
 original_quantity integer NOT NULL CHECK(original_quantity BETWEEN 1 AND 1000000),
 agreed_unit_cost_cents bigint NOT NULL CHECK(agreed_unit_cost_cents>=0), cost_provenance "CostProvenance" NOT NULL,
 terminal_effect_id uuid NOT NULL UNIQUE,
 CHECK(cost_provenance=CASE WHEN agreed_unit_cost_cents=0 THEN 'RECORDED_ZERO'::"CostProvenance" ELSE 'RECORDED'::"CostProvenance" END));
CREATE INDEX counterpart_acquisition_owner ON "CounterpartAcquisition"(owner_id,id);
CREATE TABLE "CounterpartBusiness" (
 id uuid PRIMARY KEY, owner_id uuid NOT NULL REFERENCES "User", role text NOT NULL CHECK(role IN ('BUYER','SELLER')),
 terminal_effect_id uuid NOT NULL, outcome text NOT NULL CHECK(outcome IN ('COMPLETED','CANCELLED')),
 terminal_transaction_id uuid, variant_id uuid NOT NULL REFERENCES "Variant", condition "Condition" NOT NULL,
 agreed_quantity integer NOT NULL CHECK(agreed_quantity BETWEEN 1 AND 1000000), agreed_unit_price_cents bigint NOT NULL CHECK(agreed_unit_price_cents>=0),
 completed_at timestamptz(6) NOT NULL, acquisition_id uuid UNIQUE REFERENCES "CounterpartAcquisition" DEFERRABLE INITIALLY DEFERRED,
 ledger_entry_id uuid UNIQUE REFERENCES "LedgerEntry" DEFERRABLE INITIALLY DEFERRED,
 UNIQUE(owner_id,terminal_effect_id,role),
 CHECK((role='BUYER' AND ledger_entry_id IS NULL) OR (role='SELLER' AND acquisition_id IS NULL)),
 CHECK((outcome='COMPLETED')=(terminal_transaction_id IS NOT NULL)),
 CHECK(outcome<>'CANCELLED' OR (acquisition_id IS NULL AND ledger_entry_id IS NULL)));
CREATE INDEX counterpart_business_history ON "CounterpartBusiness"(owner_id,completed_at,id);
CREATE TABLE "CounterpartConversation" (
 id uuid PRIMARY KEY, owner_id uuid NOT NULL REFERENCES "User", owner_role text NOT NULL CHECK(owner_role IN ('BUYER','SELLER')),
 variant_id uuid NOT NULL REFERENCES "Variant", created_at timestamptz(6) NOT NULL);
CREATE INDEX counterpart_conversation_owner ON "CounterpartConversation"(owner_id,id);
CREATE TABLE "CounterpartMessage" (
 id uuid PRIMARY KEY, conversation_id uuid NOT NULL REFERENCES "CounterpartConversation" DEFERRABLE INITIALLY DEFERRED,
 author_kind text NOT NULL CHECK(author_kind IN ('OWNER','DELETED_COUNTERPARTY')),
 body text, created_at timestamptz(6) NOT NULL, kind text NOT NULL CHECK(kind IN ('TEXT','SYSTEM','NEUTRAL')),
 CHECK((author_kind='OWNER' AND ((kind='TEXT' AND body IS NOT NULL) OR (kind='SYSTEM' AND body IS NULL))) OR (author_kind='DELETED_COUNTERPARTY' AND kind='NEUTRAL' AND body IS NULL)),
 UNIQUE(id,conversation_id));
CREATE INDEX counterpart_message_order ON "CounterpartMessage"(conversation_id,created_at,id);
CREATE TABLE "CounterpartReadWatermark" (
 owner_id uuid NOT NULL REFERENCES "User", conversation_id uuid NOT NULL REFERENCES "CounterpartConversation",
 last_read_message_id uuid NOT NULL, PRIMARY KEY(owner_id,conversation_id),
 FOREIGN KEY(last_read_message_id,conversation_id) REFERENCES "CounterpartMessage"(id,conversation_id));
CREATE TABLE "DeletionEnvelope" (
 subject_id uuid NOT NULL REFERENCES "DeletionRecord", phase text NOT NULL CHECK(phase IN ('PROJECTING','RECONCILING')),
 opaque_evidence_id uuid NOT NULL, encrypted_payload bytea NOT NULL CHECK(octet_length(encrypted_payload)>0),
 key_ref text NOT NULL CHECK(length(key_ref) BETWEEN 1 AND 512), schema_version integer NOT NULL CHECK(schema_version=1),
 created_at timestamptz(6) NOT NULL DEFAULT clock_timestamp(), PRIMARY KEY(subject_id,phase,opaque_evidence_id));
CREATE TABLE "FinalizationJournalEvent" (
 event_id uuid PRIMARY KEY, subject_id uuid NOT NULL UNIQUE REFERENCES "DeletionRecord",
 effective_deleted_at timestamptz(6) NOT NULL, purge_at timestamptz(6) NOT NULL,
 status text NOT NULL DEFAULT 'PENDING' CHECK(status IN ('PENDING','DELIVERED','QUARANTINED')),
 attempts integer NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 5), next_attempt timestamptz(6),
 CHECK(purge_at=((effective_deleted_at AT TIME ZONE 'UTC')+interval '6 months') AT TIME ZONE 'UTC'));
CREATE TABLE "RetentionInventory" (
 id uuid PRIMARY KEY, kind text NOT NULL CHECK(kind IN ('BACKUP','OBJECT_VERSION','JOURNAL')),
 opaque_ref text NOT NULL CHECK(length(opaque_ref) BETWEEN 1 AND 512), subject_id uuid REFERENCES "DeletionRecord",
 created_at timestamptz(6) NOT NULL, expires_at timestamptz(6) NOT NULL, observed_deleted_at timestamptz(6),
 status text NOT NULL CHECK(status IN ('PRESENT','DELETED','UNKNOWN','QUARANTINED')),
 attempts integer NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 5), next_attempt timestamptz(6), fence bigint NOT NULL DEFAULT 0,
 UNIQUE(kind,opaque_ref), CHECK(expires_at>=created_at), CHECK(kind='JOURNAL' OR expires_at<=created_at+interval '720 hours'));
CREATE TABLE "PhysicalCleanupQueue" (
 id uuid PRIMARY KEY, kind text NOT NULL CHECK(kind IN ('CIPHERTEXT','OBJECT','RECEIPT','HASH','LINK')),
 opaque_ref text NOT NULL CHECK(length(opaque_ref) BETWEEN 1 AND 512), cutoff timestamptz(6) NOT NULL,
 state text NOT NULL CHECK(state IN ('PENDING','RUNNING','DONE','QUARANTINED')), next_attempt timestamptz(6) NOT NULL,
 run_id uuid, lease_until timestamptz(6), fence bigint NOT NULL DEFAULT 0,
 attempts integer NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 5), last_error text CHECK(last_error IN ('TRANSIENT','UNAVAILABLE','INVARIANT_FAILURE')),
 UNIQUE(kind,opaque_ref));
CREATE INDEX cleanup_work ON "PhysicalCleanupQueue"(state,next_attempt,id);
REVOKE ALL ON "CounterpartAcquisition","CounterpartBusiness","CounterpartConversation","CounterpartMessage","CounterpartReadWatermark","DeletionEnvelope","FinalizationJournalEvent","RetentionInventory","PhysicalCleanupQueue" FROM PUBLIC;
-- Until an exact lifecycle effect is admitted, all new relations are closed.
-- Reuse the existing guard rather than leaving unguarded tables during upgrade.
DO $install$
DECLARE a text:=pg_catalog.quote_ident(current_schema()); g text:=pg_catalog.quote_ident(current_schema()||'_guard'); t text; base text;
BEGIN
 FOREACH t IN ARRAY ARRAY['CounterpartAcquisition','CounterpartBusiness','CounterpartConversation','CounterpartMessage','CounterpartReadWatermark','DeletionEnvelope','FinalizationJournalEvent','RetentionInventory','PhysicalCleanupQueue'] LOOP
  EXECUTE 'CREATE TRIGGER guard_admit BEFORE INSERT OR UPDATE OR DELETE ON '||a||'.'||pg_catalog.quote_ident(t)||' FOR EACH ROW EXECUTE FUNCTION '||g||'.admit_v1()';
 END LOOP;
 SELECT pg_catalog.pg_get_functiondef(p.oid) INTO STRICT base FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
 WHERE n.nspname=current_schema() AND p.proname='enter_subject_domain_v1';
 IF pg_catalog.strpos(base,'''lease_until'',NULL);')=0 THEN RAISE EXCEPTION '025 subject bootstrap source mismatch'; END IF;
 base:=pg_catalog.replace(base,'''lease_until'',NULL);','''lease_until'',NULL,''checkpoint_version'',0,''reconciliation_digest'',NULL,''finalization_event_id'',NULL,''failure_status'',NULL,''last_error'',NULL,''next_attempt'',NULL);');
 EXECUTE base;
END $install$;
CREATE FUNCTION validate_compacted_final() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
 IF EXISTS(SELECT 1 FROM "CounterpartAcquisition" a JOIN "Lot" l ON l.id=a.lot_id
  WHERE l.source_tx_id IS NOT NULL OR (a.owner_id,a.variant_id,a.condition,a.acquired_at,a.fifo_tie_id)
   IS DISTINCT FROM (l.user_id,l.variant_id,l.condition,l.acquired_at,l.fifo_tie_id)) THEN
  RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='compacted acquisition identity mismatch';
 END IF;
 IF EXISTS(SELECT 1 FROM "CounterpartBusiness" b LEFT JOIN "CounterpartAcquisition" a ON a.id=b.acquisition_id
  LEFT JOIN "LedgerEntry" e ON e.id=b.ledger_entry_id
  WHERE (b.outcome='COMPLETED' AND b.role='BUYER' AND (a.id IS NULL OR
    (b.owner_id,b.variant_id,b.condition,b.agreed_quantity,b.agreed_unit_price_cents,b.terminal_effect_id)
    IS DISTINCT FROM (a.owner_id,a.variant_id,a.condition,a.original_quantity,a.agreed_unit_cost_cents,a.terminal_effect_id)))
   OR (b.outcome='COMPLETED' AND b.role='SELLER' AND (e.id IS NULL OR e.transfer_id IS NOT NULL OR e.reservation_id IS NOT NULL OR
    (b.owner_id,b.variant_id,b.condition,b.agreed_quantity) IS DISTINCT FROM (e.user_id,e.variant_id,e.condition,e.quantity)
    OR e.proceeds_cents<>b.agreed_quantity::bigint*b.agreed_unit_price_cents OR e.gross_cents<>e.proceeds_cents-e.cost_cents))) THEN
  RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='compacted business equation mismatch';
 END IF;
 IF EXISTS(SELECT 1 FROM "CounterpartReadWatermark" w JOIN "CounterpartConversation" c ON c.id=w.conversation_id WHERE w.owner_id<>c.owner_id) THEN
  RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='detached watermark owner mismatch';
 END IF;
 IF EXISTS(SELECT 1 FROM "RetentionInventory" i LEFT JOIN "DeletionRecord" d ON d.subject_id=i.subject_id
  WHERE i.kind='JOURNAL' AND (d.purge_at IS NULL OR i.expires_at IS DISTINCT FROM d.purge_at+interval '720 hours')) THEN
  RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='journal inventory deadline mismatch';
 END IF;
 RETURN NULL;
END $fn$;
DO $install$
DECLARE t text;
BEGIN
 FOREACH t IN ARRAY ARRAY['CounterpartAcquisition','CounterpartBusiness','Lot','LedgerEntry','CounterpartConversation','CounterpartReadWatermark','RetentionInventory','DeletionRecord'] LOOP
  EXECUTE pg_catalog.format('CREATE CONSTRAINT TRIGGER validate_compacted_final AFTER INSERT OR UPDATE OR DELETE ON %I DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION validate_compacted_final()',t);
 END LOOP;
 FOREACH t IN ARRAY ARRAY['CounterpartAcquisition','CounterpartBusiness','CounterpartConversation','CounterpartMessage','DeletionEnvelope','FinalizationJournalEvent'] LOOP
  EXECUTE pg_catalog.format('CREATE TRIGGER immutable_evidence BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION immutable_evidence()',t);
 END LOOP;
END $install$;
DO $install$
BEGIN
 EXECUTE pg_catalog.format('ALTER FUNCTION validate_compacted_final() SET search_path=pg_catalog,%I,pg_temp',current_schema());
END $install$;
REVOKE ALL ON FUNCTION validate_compacted_final() FROM PUBLIC;
DO $install$
DECLARE a text:=pg_catalog.quote_ident(current_schema()); g text:=pg_catalog.quote_ident(current_schema()||'_guard'); j text:=pg_catalog.quote_ident(current_schema()||'_jobs'); r record; base text; injection text;
BEGIN
EXECUTE pg_catalog.replace(pg_catalog.replace(pg_catalog.replace($ddl$
CREATE TABLE @g@.deletion_context (
 xid xid8 PRIMARY KEY, backend integer NOT NULL, login name NOT NULL, subject_id uuid NOT NULL,
 run_id uuid, fence bigint NOT NULL, phase text NOT NULL,
 relation_name text, operation text, before_row jsonb, after_row jsonb, proposal jsonb);
REVOKE ALL ON @g@.deletion_context FROM PUBLIC;

-- Read-only admission predicate. It recognizes only a single exact effect
-- issued inside a closed recipe, never a boolean/GUC or a user-supplied scope.
CREATE FUNCTION @a@.deletion_ticket_v1(rel text,op text,before_row jsonb,after_row jsonb) RETURNS boolean
 LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
BEGIN
 RETURN EXISTS(SELECT 1 FROM @g@.deletion_context c
  WHERE c.xid=pg_catalog.pg_current_xact_id() AND c.backend=pg_catalog.pg_backend_pid() AND c.login=session_user
   AND c.relation_name=rel AND c.operation=op AND c.before_row IS NOT DISTINCT FROM deletion_ticket_v1.before_row AND c.after_row IS NOT DISTINCT FROM deletion_ticket_v1.after_row
   AND ((c.phase='REQUESTED' AND c.fence=0 AND c.run_id IS NULL AND rel='DeletionRecord' AND op='INSERT'
     AND deletion_ticket_v1.after_row->>'subject_id'=c.subject_id::text AND deletion_ticket_v1.after_row->>'phase'='REQUESTED')
    OR (c.phase='CLEANUP_QUEUE' AND rel='PhysicalCleanupQueue' AND op='UPDATE' AND EXISTS(SELECT 1 FROM @g@.command WHERE login=session_user AND command='RetentionSweep.v1' AND recipe='SUBJECT_EFFECT' AND revision=1))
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

-- Private exact-row executor, not granted to any LOGIN. Only closed recipes
-- create its context and choose the relation, operation and complete row image.
CREATE FUNCTION @a@.deletion_write_v1(rel text,before_row jsonb,after_row jsonb) RETURNS void
 LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE cols text; changed integer; op text;
BEGIN
 IF NOT EXISTS(SELECT 1 FROM @g@.deletion_context WHERE xid=pg_catalog.pg_current_xact_id() AND backend=pg_catalog.pg_backend_pid() AND login=session_user AND relation_name IS NULL)
  OR rel NOT IN ('DeletionRecord','User','Session','AuthToken','UserProfile','ShareSetting','PreferredGame','KeepOverride','VariantPolicy',
   'CounterpartAcquisition','CounterpartBusiness','CounterpartConversation','CounterpartMessage','CounterpartReadWatermark',
   'DeletionEnvelope','FinalizationJournalEvent','RetainedEvidence','PhysicalCleanupQueue','RetentionReadAudit','RetentionInventory','RetentionInventorySeal','RestoreSuppression',
   'Listing','ListingPhoto','PhotoUpload','Lot','CostCorrection','FinancialCorrection','LedgerEntry','Reservation','ReservationRevision','ReservationAllocation',
   'Transfer','SaleAllocation','StockAdjustment','StockAdjustmentAllocation','StockVersion','Review','Reference','Report','ModerationAction','Conversation','Message','ReadWatermark','MutationReceipt','Outbox','MutationPrincipal')
  OR (before_row IS NULL AND after_row IS NULL) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='deletion write denied'; END IF;
 op:=CASE WHEN before_row IS NULL THEN 'INSERT' WHEN after_row IS NULL THEN 'DELETE' ELSE 'UPDATE' END;
 UPDATE @g@.deletion_context SET relation_name=rel,operation=op,before_row=deletion_write_v1.before_row,after_row=deletion_write_v1.after_row WHERE xid=pg_catalog.pg_current_xact_id();
 IF op='DELETE' THEN
  EXECUTE pg_catalog.format('DELETE FROM @a@.%I row WHERE to_jsonb(row)=$1',rel) USING before_row;
 ELSIF op='INSERT' THEN
  EXECUTE pg_catalog.format('INSERT INTO @a@.%I SELECT (jsonb_populate_record(NULL::@a@.%I,$1)).*',rel,rel) USING after_row;
 ELSE
  SELECT pg_catalog.string_agg(pg_catalog.format('%I=(jsonb_populate_record(NULL::@a@.%I,$2)).%I',attname,rel,attname),',') INTO cols
   FROM pg_catalog.pg_attribute WHERE attrelid=pg_catalog.to_regclass('@a@.'||pg_catalog.quote_ident(rel)) AND attnum>0 AND NOT attisdropped;
  EXECUTE pg_catalog.format('UPDATE @a@.%I row SET %s WHERE to_jsonb(row)=$1',rel,cols) USING before_row,after_row;
 END IF;
 GET DIAGNOSTICS changed=ROW_COUNT;
 IF changed<>1 THEN RAISE EXCEPTION USING ERRCODE='40001',MESSAGE='deletion effect changed'; END IF;
 UPDATE @g@.deletion_context SET relation_name=NULL,operation=NULL,before_row=NULL,after_row=NULL WHERE xid=pg_catalog.pg_current_xact_id();
END $fn$;

CREATE FUNCTION @a@.request_deletion_v1(actor uuid,sid uuid) RETURNS void
 LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE row jsonb;
BEGIN
 IF pg_catalog.current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION USING ERRCODE='0A000',MESSAGE='unsupported transaction isolation'; END IF;
 IF EXISTS(SELECT 1 FROM @g@.context WHERE xid=pg_catalog.pg_current_xact_id()) OR EXISTS(SELECT 1 FROM @j@.context WHERE xid=pg_catalog.pg_current_xact_id()) OR EXISTS(SELECT 1 FROM @g@.deletion_context WHERE xid=pg_catalog.pg_current_xact_id()) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='deletion reentry denied'; END IF;
 PERFORM id FROM @a@."User" WHERE id=actor AND disabled_at IS NULL FOR UPDATE;
 IF NOT FOUND OR NOT EXISTS(SELECT 1 FROM @a@."Session" WHERE id=sid AND user_id=actor AND revoked_at IS NULL AND expires_at>pg_catalog.clock_timestamp()) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='FORBIDDEN'; END IF;
 IF EXISTS(SELECT 1 FROM @a@."DeletionRecord" WHERE subject_id=actor) THEN RETURN; END IF;
 INSERT INTO @g@.deletion_context(xid,backend,login,subject_id,fence,phase) VALUES(pg_catalog.pg_current_xact_id(),pg_catalog.pg_backend_pid(),session_user,actor,0,'REQUESTED');
 row:=pg_catalog.jsonb_build_object('subject_id',actor,'effective_deleted_at',NULL,'purge_at',NULL,'phase','REQUESTED','cursor',NULL,'attempts',0,'fence',0,'run_id',NULL,'lease_until',NULL,'checkpoint_version',0,'reconciliation_digest',NULL,'finalization_event_id',NULL,'failure_status',NULL,'last_error',NULL,'next_attempt',NULL);
 PERFORM @a@.deletion_write_v1('DeletionRecord',NULL,row);
 INSERT INTO @j@.subject_capability(login,subject_id) SELECT login,actor FROM @g@.command WHERE command='DeletionStep.v1' AND recipe='SUBJECT_EFFECT' AND revision=1 ON CONFLICT DO NOTHING;
 DELETE FROM @g@.deletion_context WHERE xid=pg_catalog.pg_current_xact_id();
END $fn$;
REVOKE ALL ON FUNCTION @a@.deletion_ticket_v1(text,text,jsonb,jsonb),@a@.deletion_write_v1(text,jsonb,jsonb),@a@.request_deletion_v1(uuid,uuid) FROM PUBLIC;
$ddl$,'@a@',a),'@g@',g),'@j@',j);

-- Insert the exact-ticket check into BEFORE guards only. Every ordinary branch
-- remains byte-for-byte after the check. There is no trigger disable, runtime
-- owner/superuser exemption, or broad lifecycle flag.
injection:='IF '||a||'.deletion_ticket_v1(TG_TABLE_NAME,TG_OP,CASE WHEN TG_OP=''INSERT'' THEN NULL ELSE pg_catalog.to_jsonb(OLD) END,CASE WHEN TG_OP=''DELETE'' THEN NULL ELSE pg_catalog.to_jsonb(NEW) END) THEN IF TG_OP=''DELETE'' THEN RETURN OLD; ELSE RETURN NEW; END IF; END IF;';
FOR r IN SELECT DISTINCT p.oid FROM pg_catalog.pg_trigger tr JOIN pg_catalog.pg_class cl ON cl.oid=tr.tgrelid JOIN pg_catalog.pg_namespace n ON n.oid=cl.relnamespace JOIN pg_catalog.pg_proc p ON p.oid=tr.tgfoid
 WHERE n.nspname=current_schema() AND NOT tr.tgisinternal AND (tr.tgtype::integer & 2)=2
  AND tr.tgname IN ('guard_admit','immutable_evidence','stable_lot','stable_reservation') LOOP
 SELECT pg_catalog.pg_get_functiondef(r.oid) INTO base;
 base:=pg_catalog.regexp_replace(base,'\mBEGIN\M','BEGIN '||injection,'i');
 EXECUTE base;
END LOOP;
SELECT pg_catalog.pg_get_functiondef(p.oid) INTO STRICT base FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname=current_schema()||'_guard' AND p.proname='fresh_receipt_v1';
EXECUTE pg_catalog.regexp_replace(base,'\mBEGIN\M','BEGIN '||injection,'i');
-- Immutable evidence remains deny-by-default, now under the isolated domain
-- validator owner so runtime callers never need EXECUTE on the private predicate.
EXECUTE 'ALTER FUNCTION '||a||'.immutable_evidence() SECURITY DEFINER';
END $install$;
DO $install$
DECLARE a text:=pg_catalog.quote_ident(current_schema()); g text:=pg_catalog.quote_ident(current_schema()||'_guard'); j text:=pg_catalog.quote_ident(current_schema()||'_jobs'); base text;
BEGIN
-- Keep the existing lease family, extending only the new active phases.
SELECT pg_catalog.pg_get_functiondef(p.oid) INTO STRICT base FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname=current_schema()||'_jobs' AND p.proname='subject_lease_v1';
IF pg_catalog.strpos(base,'row.phase<>''DISABLED''')=0 THEN RAISE EXCEPTION '025 subject lease source mismatch'; END IF;
EXECUTE pg_catalog.replace(base,'row.phase<>''DISABLED''','row.phase NOT IN (''DISABLED'',''REQUESTED'',''ACCESS_DISABLED'',''PROJECTING'',''RECONCILING'') OR row.failure_status IS NOT NULL');
EXECUTE pg_catalog.replace(pg_catalog.replace(pg_catalog.replace($ddl$
CREATE FUNCTION @a@.deletion_enter_v1(subject uuid,run uuid,f bigint,version bigint,expected_phase text,survivors uuid[]) RETURNS @a@."DeletionRecord"
 LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE d @a@."DeletionRecord"; uid uuid;
BEGIN
 IF pg_catalog.current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION USING ERRCODE='0A000',MESSAGE='unsupported transaction isolation'; END IF;
 IF EXISTS(SELECT 1 FROM @g@.context WHERE xid=pg_catalog.pg_current_xact_id()) OR EXISTS(SELECT 1 FROM @j@.context WHERE xid=pg_catalog.pg_current_xact_id()) OR EXISTS(SELECT 1 FROM @g@.deletion_context WHERE xid=pg_catalog.pg_current_xact_id())
  OR NOT EXISTS(SELECT 1 FROM @j@.subject_capability WHERE login=session_user AND subject_id=subject)
  OR NOT EXISTS(SELECT 1 FROM @g@.command WHERE login=session_user AND command='DeletionStep.v1' AND recipe='SUBJECT_EFFECT' AND revision=1)
  OR survivors IS NULL OR pg_catalog.cardinality(survivors)>100 THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='FORBIDDEN'; END IF;
 FOR uid IN SELECT id FROM @a@."User" WHERE id=subject OR id=ANY(survivors) ORDER BY id FOR UPDATE LOOP NULL; END LOOP;
 SELECT * INTO d FROM @a@."DeletionRecord" WHERE subject_id=subject FOR UPDATE;
 IF NOT FOUND OR d.run_id IS DISTINCT FROM run OR d.fence IS DISTINCT FROM f OR d.checkpoint_version IS DISTINCT FROM version OR d.phase IS DISTINCT FROM expected_phase
  OR d.failure_status IS NOT NULL OR d.lease_until IS NULL OR d.lease_until<=pg_catalog.clock_timestamp() OR d.next_attempt>pg_catalog.clock_timestamp() THEN RAISE EXCEPTION USING ERRCODE='40001',MESSAGE='STALE_DELETION_CHECKPOINT'; END IF;
 IF EXISTS(SELECT 1 FROM @a@."Reservation" WHERE subject IN (seller_id,buyer_id) AND status IN ('PENDING','PROCESSING'))
  OR EXISTS(SELECT 1 FROM @j@.subject_capability cap JOIN @g@.command cmd USING(login) WHERE cap.subject_id=subject AND cmd.command='DueDisabledCleanup.v1' AND cmd.recipe='DISABLE_CLEANUP')
 THEN RAISE EXCEPTION USING ERRCODE='55000',MESSAGE='DELETION_PENDING'; END IF;
 INSERT INTO @g@.deletion_context(xid,backend,login,subject_id,run_id,fence,phase) VALUES(pg_catalog.pg_current_xact_id(),pg_catalog.pg_backend_pid(),session_user,subject,run,f,d.phase);
 RETURN d;
END $fn$;
CREATE FUNCTION @a@.deletion_disable_v1(subject uuid,run uuid,f bigint,version bigint) RETURNS void
 LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE d @a@."DeletionRecord"; row jsonb; t text;
BEGIN
 d:=@a@.deletion_enter_v1(subject,run,f,version,'REQUESTED',ARRAY[]::uuid[]);
 SELECT pg_catalog.to_jsonb(u) INTO STRICT row FROM @a@."User" u WHERE id=subject;
 -- Disable and remove bounded credentials in the same transaction, before
 -- any business projection. Oversized input fails closed, never half-revokes.
 IF (SELECT count(*) FROM @a@."Session" WHERE user_id=subject)+(SELECT count(*) FROM @a@."AuthToken" WHERE user_id=subject)>1000 THEN RAISE EXCEPTION USING ERRCODE='54000',MESSAGE='DELETION_DEPENDENT_LIMIT'; END IF;
 PERFORM @a@.deletion_write_v1('User',row,row||pg_catalog.jsonb_build_object('disabled_at',coalesce((row->>'disabled_at')::timestamptz,pg_catalog.clock_timestamp()),'email_norm',NULL,'auth_provider',NULL,'google_sub',NULL,'password_hash',NULL,'operator',false));
 FOREACH t IN ARRAY ARRAY['Session','AuthToken','UserProfile','ShareSetting','PreferredGame'] LOOP
  FOR row IN EXECUTE pg_catalog.format('SELECT to_jsonb(r) FROM @a@.%I r WHERE user_id=$1',t) USING subject LOOP
   PERFORM @a@.deletion_write_v1(t,row,NULL);
  END LOOP;
 END LOOP;
 PERFORM @a@.deletion_write_v1('DeletionRecord',pg_catalog.to_jsonb(d),pg_catalog.to_jsonb(d)||pg_catalog.jsonb_build_object('phase','ACCESS_DISABLED','checkpoint_version',d.checkpoint_version+1));
 DELETE FROM @g@.deletion_context WHERE xid=pg_catalog.pg_current_xact_id();
END $fn$;
REVOKE ALL ON FUNCTION @a@.deletion_enter_v1(uuid,uuid,bigint,bigint,text,uuid[]),@a@.deletion_disable_v1(uuid,uuid,bigint,bigint) FROM PUBLIC;
$ddl$,'@a@',a),'@g@',g),'@j@',j);
END $install$;
-- Cyclic accepted revision references are deferred only for final-state
-- validation; ordinary guards and every FK remain installed and enforced.
DO $install$
DECLARE r record;
BEGIN
 FOR r IN SELECT conrelid::regclass rel,conname FROM pg_catalog.pg_constraint
 WHERE contype='f' AND conrelid='"ReservationRevision"'::regclass
 AND confrelid IN ('"Reservation"'::regclass,'"ReservationRevision"'::regclass) LOOP
  EXECUTE pg_catalog.format('ALTER TABLE %s ALTER CONSTRAINT %I DEFERRABLE INITIALLY DEFERRED',r.rel,r.conname);
 END LOOP;
END $install$;
DO $install$
DECLARE a text:=pg_catalog.quote_ident(current_schema()); g text:=pg_catalog.quote_ident(current_schema()||'_guard'); j text:=pg_catalog.quote_ident(current_schema()||'_jobs');
BEGIN
EXECUTE pg_catalog.replace(pg_catalog.replace(pg_catalog.replace($ddl$
-- Minimal private evidence, not a copy of the seller's chain. The digest binds
-- an externally sealed envelope to the exact bounded source facts at projection.
CREATE FUNCTION @a@.deletion_facts_v1(subject uuid,lim integer) RETURNS jsonb
 LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE roots uuid[]; total bigint;
BEGIN
 IF lim IS NULL OR lim NOT BETWEEN 1 AND 100 THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='INVALID_BATCH_LIMIT'; END IF;
 SELECT array_agg(id) INTO roots FROM (SELECT id FROM @a@."Reservation" WHERE subject IN (seller_id,buyer_id) AND status IN ('COMPLETED','CANCELLED') UNION SELECT terminal_effect_id FROM @a@."CounterpartBusiness" WHERE owner_id=subject ORDER BY id LIMIT lim)s;
 -- Bound extraction BEFORE returning private bytes to the external envelope,
 -- not only the subsequent destructive transaction. No free-text/audit blobs.
 SELECT (SELECT count(*) FROM @a@."ReservationRevision" WHERE reservation_id=ANY(roots))+
  (SELECT count(*) FROM @a@."ReservationAllocation" WHERE reservation_id=ANY(roots))+
  (SELECT count(*) FROM @a@."Review" WHERE reservation_id=ANY(roots))+
  (SELECT count(*) FROM @a@."MutationReceipt" WHERE resource_id=ANY(roots))+
  (SELECT count(*) FROM @a@."FinancialCorrection" WHERE ledger_entry_id IN (SELECT id FROM @a@."LedgerEntry" WHERE reservation_id=ANY(roots)))+
  (SELECT count(*) FROM @a@."CostCorrection" WHERE lot_id IN (SELECT lot_id FROM @a@."ReservationAllocation" WHERE reservation_id=ANY(roots) UNION SELECT id FROM @a@."Lot" WHERE source_tx_id IN (SELECT id FROM @a@."Transfer" WHERE reservation_id=ANY(roots))))+
  (SELECT count(*) FROM @a@."SaleAllocation" WHERE transfer_id IN (SELECT id FROM @a@."Transfer" WHERE reservation_id=ANY(roots)))+
  (SELECT count(*) FROM @a@."FinancialCorrection" WHERE ledger_entry_id IN (SELECT ledger_entry_id FROM @a@."CounterpartBusiness" WHERE owner_id=subject AND terminal_effect_id=ANY(roots)))+
  (SELECT count(*) FROM @a@."CostCorrection" WHERE lot_id IN (SELECT a.lot_id FROM @a@."CounterpartBusiness" b JOIN @a@."CounterpartAcquisition" a ON a.id=b.acquisition_id WHERE b.owner_id=subject AND b.terminal_effect_id=ANY(roots)))+
  (SELECT count(*) FROM @a@."Outbox" WHERE effect_id=ANY(roots) OR effect_id IN (SELECT id FROM @a@."Transfer" WHERE reservation_id=ANY(roots))) INTO total;
 IF total>1000 THEN RAISE EXCEPTION USING ERRCODE='54000',MESSAGE='DELETION_DEPENDENT_LIMIT'; END IF;
 IF (SELECT count(*) FROM @a@."DeletionEnvelope" WHERE subject_id=subject)+coalesce(cardinality(roots),0)>1000 THEN RAISE EXCEPTION USING ERRCODE='54000',MESSAGE='DELETION_FINALIZATION_CAPACITY'; END IF;
 RETURN (SELECT coalesce(jsonb_agg(fact ORDER BY id),'[]'::jsonb) FROM (
 SELECT r.id,jsonb_build_object('evidence_version',1,'terminal_effect_id',r.id,'role',CASE WHEN r.seller_id=subject THEN 'SELLER' ELSE 'BUYER' END,
  'outcome',r.status,'variant_id',r.variant_id,'condition',r.condition,'quantity',r.quantity,'agreed_unit_price_cents',r.agreed_unit_price_cents::text,
  'completed_at',r.completed_at) || CASE WHEN r.seller_id=subject THEN jsonb_build_object(
   'accepted_revisions',(SELECT coalesce(jsonb_agg(jsonb_build_object('revision_no',v.revision_no,'cause',v.cause,'quantity',v.quantity,'agreed_unit_price_cents',v.agreed_unit_price_cents::text,'effective_cost_total_cents',v.effective_cost_total_cents::text,'recorded_quantity',v.recorded_quantity,'defaulted_quantity',v.defaulted_quantity,'accepted_at',v.accepted_at,
    'allocations',(SELECT coalesce(jsonb_agg(jsonb_build_object('ordinal',q.ordinal,'quantity',q.quantity,'source_unit_cost_cents',q.source_unit_cost_cents::text,'cost_provenance',q.cost_provenance,'effective_unit_cost_cents',q.effective_unit_cost_cents::text,'defaulted',q.defaulted,'lot_cost_version',q.lot_cost_version) ORDER BY q.ordinal),'[]'::jsonb) FROM @a@."ReservationAllocation" q WHERE q.revision_id=v.id)) ORDER BY v.revision_no),'[]'::jsonb) FROM @a@."ReservationRevision" v WHERE v.reservation_id=r.id),
   'sale_allocations',(SELECT coalesce(jsonb_agg(jsonb_build_object('ordinal',q.ordinal,'quantity',s.quantity,'source_unit_cost_cents',s.source_unit_cost_cents::text,'cost_provenance',s.cost_provenance,'effective_unit_cost_cents',s.effective_unit_cost_cents::text,'defaulted',s.defaulted) ORDER BY q.ordinal),'[]'::jsonb) FROM @a@."SaleAllocation" s JOIN @a@."ReservationAllocation" q ON q.id=s.reservation_allocation_id WHERE s.transfer_id=tr.id),
   'ledger',(SELECT jsonb_build_object('kind',e.kind,'quantity',e.quantity,'proceeds_cents',e.proceeds_cents::text,'cost_cents',e.cost_cents::text,'gross_cents',e.gross_cents::text) FROM @a@."LedgerEntry" e WHERE e.transfer_id=tr.id AND e.user_id=subject),
   'financial_corrections',(SELECT coalesce(jsonb_agg(jsonb_build_object('created_at',c.created_at,'before',jsonb_build_object('proceeds_cents',c.before->>'proceeds_cents','cost_cents',c.before->>'cost_cents','gross_cents',c.before->>'gross_cents'),'after',jsonb_build_object('proceeds_cents',c.after->>'proceeds_cents','cost_cents',c.after->>'cost_cents','gross_cents',c.after->>'gross_cents')) ORDER BY c.created_at,c.id),'[]'::jsonb) FROM @a@."FinancialCorrection" c JOIN @a@."LedgerEntry" e ON e.id=c.ledger_entry_id WHERE e.transfer_id=tr.id AND e.user_id=subject)
  ) ELSE jsonb_build_object('acquisition',CASE WHEN tr.id IS NULL THEN NULL ELSE jsonb_build_object('accepted_quantity',tr.quantity,'accepted_unit_cost_cents',tr.buyer_cost_cents::text,'accepted_cost_provenance',CASE WHEN tr.buyer_cost_cents=0 THEN 'RECORDED_ZERO' ELSE 'RECORDED' END,'current_quantity',l.quantity,'current_unit_cost_cents',l.unit_cost_cents::text,'current_cost_provenance',l.cost_provenance,'cost_version',l.cost_version,'acquired_at',l.acquired_at) END) END ||
  jsonb_build_object('cost_corrections',(SELECT coalesce(jsonb_agg(jsonb_build_object('allocation_ordinals',(SELECT coalesce(jsonb_agg(DISTINCT q.ordinal ORDER BY q.ordinal),'[]'::jsonb) FROM @a@."ReservationAllocation" q WHERE q.reservation_id=r.id AND q.lot_id=c.lot_id),'before_cents',c.before_cents::text,'after_cents',c.after_cents::text,'before_provenance',c.before_provenance,'after_provenance',c.after_provenance,'prior_cost_version',c.prior_cost_version,'created_at',c.created_at) ORDER BY c.created_at,c.id),'[]'::jsonb) FROM @a@."CostCorrection" c WHERE c.actor_id=subject AND (CASE WHEN r.seller_id=subject THEN c.lot_id IN (SELECT lot_id FROM @a@."ReservationAllocation" WHERE reservation_id=r.id) ELSE c.lot_id=l.id END))) fact
 FROM @a@."Reservation" r LEFT JOIN @a@."Transfer" tr ON tr.reservation_id=r.id LEFT JOIN @a@."Lot" l ON l.source_tx_id=tr.id WHERE r.id=ANY(roots)
 UNION ALL
 -- Sequential deletion has no original private chain to reconstruct. Seal
 -- only the surviving owner's available facts, explicitly marked COMPACTED.
 SELECT b.terminal_effect_id,jsonb_build_object('evidence_version',1,'evidence_source','COMPACTED','terminal_effect_id',b.terminal_effect_id,'role',b.role,
  'outcome',b.outcome,'variant_id',b.variant_id,'condition',b.condition,'quantity',b.agreed_quantity,'agreed_unit_price_cents',b.agreed_unit_price_cents::text,'completed_at',b.completed_at) ||
  CASE WHEN b.role='SELLER' THEN jsonb_build_object('accepted_revisions','[]'::jsonb,'sale_allocations','[]'::jsonb,
   'ledger',CASE WHEN e.id IS NULL THEN NULL ELSE jsonb_build_object('kind',e.kind,'quantity',e.quantity,'proceeds_cents',e.proceeds_cents::text,'cost_cents',e.cost_cents::text,'gross_cents',e.gross_cents::text) END,
   'financial_corrections',(SELECT coalesce(jsonb_agg(jsonb_build_object('created_at',c.created_at,'before',jsonb_build_object('proceeds_cents',c.before->>'proceeds_cents','cost_cents',c.before->>'cost_cents','gross_cents',c.before->>'gross_cents'),'after',jsonb_build_object('proceeds_cents',c.after->>'proceeds_cents','cost_cents',c.after->>'cost_cents','gross_cents',c.after->>'gross_cents')) ORDER BY c.created_at,c.id),'[]'::jsonb) FROM @a@."FinancialCorrection" c WHERE c.ledger_entry_id=e.id AND c.actor_id=subject))
  ELSE jsonb_build_object('acquisition',CASE WHEN a.id IS NULL THEN NULL ELSE jsonb_build_object('accepted_quantity',a.original_quantity,'accepted_unit_cost_cents',a.agreed_unit_cost_cents::text,'accepted_cost_provenance',a.cost_provenance,'current_quantity',l.quantity,'current_unit_cost_cents',l.unit_cost_cents::text,'current_cost_provenance',l.cost_provenance,'cost_version',l.cost_version,'acquired_at',a.acquired_at) END) END ||
  jsonb_build_object('cost_corrections',(SELECT coalesce(jsonb_agg(jsonb_build_object('allocation_ordinals','[]'::jsonb,'before_cents',c.before_cents::text,'after_cents',c.after_cents::text,'before_provenance',c.before_provenance,'after_provenance',c.after_provenance,'prior_cost_version',c.prior_cost_version,'created_at',c.created_at) ORDER BY c.created_at,c.id),'[]'::jsonb) FROM @a@."CostCorrection" c WHERE c.actor_id=subject AND c.lot_id=l.id))
 FROM @a@."CounterpartBusiness" b LEFT JOIN @a@."CounterpartAcquisition" a ON a.id=b.acquisition_id AND a.owner_id=subject LEFT JOIN @a@."Lot" l ON l.id=a.lot_id AND l.user_id=subject LEFT JOIN @a@."LedgerEntry" e ON e.id=b.ledger_entry_id AND e.user_id=subject
 WHERE b.owner_id=subject AND b.terminal_effect_id=ANY(roots))s);
END
$fn$;
CREATE FUNCTION @a@.deletion_evidence_v1(subject uuid,run uuid,f bigint,version bigint,lim integer) RETURNS jsonb
 LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
BEGIN
 IF lim IS NULL OR lim NOT BETWEEN 1 AND 100 OR NOT EXISTS(SELECT 1 FROM @j@.subject_capability WHERE login=session_user AND subject_id=subject)
  OR NOT EXISTS(SELECT 1 FROM @g@.command WHERE login=session_user AND command='DeletionStep.v1' AND recipe='SUBJECT_EFFECT' AND revision=1)
  OR NOT EXISTS(SELECT 1 FROM @a@."DeletionRecord" d WHERE d.subject_id=subject AND d.run_id=run AND d.fence=f AND d.checkpoint_version=version AND d.phase IN ('ACCESS_DISABLED','PROJECTING') AND d.failure_status IS NULL AND d.lease_until>clock_timestamp())
 THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='FORBIDDEN'; END IF;
 RETURN (SELECT coalesce(jsonb_agg(jsonb_build_object('plaintext',v,'digest',encode(sha256(convert_to(v::text,'UTF8')),'hex'))),'[]'::jsonb) FROM jsonb_array_elements(@a@.deletion_facts_v1(subject,lim))v);
END $fn$;
CREATE FUNCTION @a@.deletion_project_v1(subject uuid,run uuid,f bigint,version bigint,lim integer,envelopes jsonb) RETURNS void
 LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE d @a@."DeletionRecord"; r @a@."Reservation"; tr @a@."Transfer"; l @a@."Lot"; e @a@."LedgerEntry"; compact @a@."CounterpartBusiness";
 survivors uuid[]; roots uuid[]; row jsonb; fact jsonb; env jsonb; digest text; count integer; t text; uid uuid; stock record; last_id uuid;
BEGIN
 IF lim IS NULL OR lim NOT BETWEEN 1 AND 100 OR jsonb_typeof(envelopes) IS DISTINCT FROM 'array' OR jsonb_array_length(envelopes)>100 THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='INVALID_BATCH_LIMIT'; END IF;
 SELECT array_agg(id ORDER BY id),array_agg(CASE WHEN seller_id=subject THEN buyer_id ELSE seller_id END ORDER BY id) INTO roots,survivors
 FROM (SELECT * FROM @a@."Reservation" WHERE subject IN (seller_id,buyer_id) ORDER BY id LIMIT lim)s;
 SELECT array_agg(id ORDER BY id) INTO roots FROM (SELECT id FROM @a@."Reservation" WHERE subject IN (seller_id,buyer_id) UNION SELECT terminal_effect_id FROM @a@."CounterpartBusiness" WHERE owner_id=subject ORDER BY id LIMIT lim)s;
 SELECT phase INTO t FROM @a@."DeletionRecord" WHERE subject_id=subject;
 IF t NOT IN ('ACCESS_DISABLED','PROJECTING') THEN RAISE EXCEPTION USING ERRCODE='40001',MESSAGE='STALE_DELETION_CHECKPOINT'; END IF;
 d:=@a@.deletion_enter_v1(subject,run,f,version,t,coalesce(survivors,ARRAY[]::uuid[]));
 -- Discovery is not authority: after sorted User locks, re-discover exactly the
 -- same roots. All active writers take User locks before business locks.
 IF roots IS DISTINCT FROM (SELECT array_agg(id ORDER BY id) FROM (SELECT id FROM @a@."Reservation" WHERE subject IN (seller_id,buyer_id) UNION SELECT terminal_effect_id FROM @a@."CounterpartBusiness" WHERE owner_id=subject ORDER BY id LIMIT lim)s) THEN RAISE EXCEPTION USING ERRCODE='40001',MESSAGE='DELETION_DISCOVERY_CHANGED'; END IF;
 FOR stock IN SELECT DISTINCT u.id user_id,q.variant_id FROM @a@."Reservation" q JOIN @a@."User" u ON u.id IN (q.seller_id,q.buyer_id) WHERE q.id=ANY(roots) UNION SELECT owner_id,variant_id FROM @a@."CounterpartBusiness" WHERE owner_id=subject AND terminal_effect_id=ANY(roots) ORDER BY user_id,variant_id LOOP
  PERFORM pg_advisory_xact_lock(hashtextextended(stock.user_id::text||':'||stock.variant_id::text,0));
  PERFORM 1 FROM @a@."StockVersion" WHERE user_id=stock.user_id AND variant_id=stock.variant_id FOR UPDATE;
 END LOOP;
 PERFORM 1 FROM @a@."Listing" WHERE id IN (SELECT listing_id FROM @a@."Reservation" WHERE id=ANY(roots)) ORDER BY id FOR UPDATE;
 PERFORM 1 FROM @a@."Reservation" WHERE id=ANY(roots) ORDER BY id FOR UPDATE;
 PERFORM 1 FROM @a@."Lot" WHERE id IN (SELECT lot_id FROM @a@."ReservationAllocation" WHERE reservation_id=ANY(roots)) OR source_tx_id IN (SELECT id FROM @a@."Transfer" WHERE reservation_id=ANY(roots)) OR id IN (SELECT a.lot_id FROM @a@."CounterpartBusiness" b JOIN @a@."CounterpartAcquisition" a ON a.id=b.acquisition_id WHERE b.owner_id=subject AND b.terminal_effect_id=ANY(roots)) ORDER BY id FOR UPDATE;
 -- Explicit dependent input bound. No unbounded terminal-chain operation.
 SELECT (SELECT count(*) FROM @a@."ReservationRevision" WHERE reservation_id=ANY(roots))+
  (SELECT count(*) FROM @a@."ReservationAllocation" WHERE reservation_id=ANY(roots))+
  (SELECT count(*) FROM @a@."Review" WHERE reservation_id=ANY(roots))+
  (SELECT count(*) FROM @a@."MutationReceipt" WHERE resource_id=ANY(roots))+
  (SELECT count(*) FROM @a@."FinancialCorrection" WHERE ledger_entry_id IN (SELECT id FROM @a@."LedgerEntry" WHERE reservation_id=ANY(roots)))+
  (SELECT count(*) FROM @a@."Outbox" WHERE effect_id=ANY(roots) OR effect_id IN (SELECT id FROM @a@."Transfer" WHERE reservation_id=ANY(roots))) INTO count;
 IF count>1000 THEN RAISE EXCEPTION USING ERRCODE='54000',MESSAGE='DELETION_DEPENDENT_LIMIT'; END IF;
 IF jsonb_array_length(envelopes)<>coalesce(cardinality(roots),0) THEN RAISE EXCEPTION USING ERRCODE='55000',MESSAGE='ENVELOPE_REQUIRED'; END IF;
 -- Bound the eventual atomic deadline move under User/fence locks. Overflow
 -- stays incomplete; never truncate evidence or begin its retention clock.
 IF (SELECT count(*) FROM @a@."DeletionEnvelope" WHERE subject_id=subject)+jsonb_array_length(envelopes)>1000
  OR (SELECT coalesce(sum(octet_length(encrypted_payload)),0) FROM @a@."DeletionEnvelope" WHERE subject_id=subject)+
     (SELECT coalesce(sum(length(v->>'ciphertext')/2),0) FROM jsonb_array_elements(envelopes)v)>16777216
 THEN RAISE EXCEPTION USING ERRCODE='54000',MESSAGE='DELETION_FINALIZATION_CAPACITY'; END IF;
 FOR fact IN SELECT v FROM jsonb_array_elements(@a@.deletion_facts_v1(subject,lim))v LOOP
  digest:=encode(sha256(convert_to(fact::text,'UTF8')),'hex');
  SELECT v INTO env FROM jsonb_array_elements(envelopes)v WHERE v->>'digest'=digest;
  IF env IS NULL OR (SELECT count(*) FROM jsonb_array_elements(envelopes)v WHERE v->>'digest'=digest)<>1
   OR env->>'key_ref' IS NULL OR env->>'ciphertext' IS NULL OR length(env->>'ciphertext') NOT BETWEEN 2 AND 2097152 THEN RAISE EXCEPTION USING ERRCODE='55000',MESSAGE='ENVELOPE_REQUIRED'; END IF;
  PERFORM @a@.deletion_write_v1('DeletionEnvelope',NULL,jsonb_build_object('subject_id',subject,'phase','PROJECTING','opaque_evidence_id',(env->>'opaque_evidence_id')::uuid,'encrypted_payload',decode(env->>'ciphertext','hex'),'key_ref',env->>'key_ref','schema_version',1,'created_at',clock_timestamp()));
 END LOOP;
 FOR r IN SELECT * FROM @a@."Reservation" WHERE id=ANY(roots) ORDER BY id LOOP
  uid:=CASE WHEN r.seller_id=subject THEN r.buyer_id ELSE r.seller_id END;
  SELECT * INTO tr FROM @a@."Transfer" WHERE reservation_id=r.id;
  SELECT * INTO l FROM @a@."Lot" WHERE source_tx_id=tr.id;
  SELECT * INTO e FROM @a@."LedgerEntry" WHERE transfer_id=tr.id AND user_id=r.seller_id;
  PERFORM @a@.deletion_forget_v1(ARRAY[r.id,tr.id]);
  IF r.status='COMPLETED' AND (tr.id IS NULL OR l.id IS NULL OR e.id IS NULL) THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='DELETION_BUNDLE_INVALID'; END IF;
  IF r.status='COMPLETED' AND r.seller_id=subject THEN
   PERFORM @a@.deletion_write_v1('CounterpartAcquisition',NULL,jsonb_build_object('id',gen_random_uuid(),'owner_id',uid,'lot_id',l.id,'variant_id',r.variant_id,'condition',r.condition,'acquired_at',l.acquired_at,'fifo_tie_id',l.fifo_tie_id,'original_quantity',tr.quantity,'agreed_unit_cost_cents',tr.buyer_cost_cents,'cost_provenance',CASE WHEN tr.buyer_cost_cents=0 THEN 'RECORDED_ZERO' ELSE 'RECORDED' END,'terminal_effect_id',r.id));
   PERFORM @a@.deletion_write_v1('Lot',to_jsonb(l),to_jsonb(l)||jsonb_build_object('source_tx_id',NULL));
  END IF;
  IF r.status='COMPLETED' AND r.buyer_id=subject THEN
   PERFORM @a@.deletion_write_v1('LedgerEntry',to_jsonb(e),to_jsonb(e)||jsonb_build_object('reservation_id',NULL,'transfer_id',NULL,'evidence','{}'::jsonb));
  END IF;
  PERFORM @a@.deletion_write_v1('CounterpartBusiness',NULL,jsonb_build_object('id',gen_random_uuid(),'owner_id',uid,'role',CASE WHEN r.seller_id=subject THEN 'BUYER' ELSE 'SELLER' END,'terminal_effect_id',r.id,'outcome',r.status,'terminal_transaction_id',tr.id,'variant_id',r.variant_id,'condition',r.condition,'agreed_quantity',r.quantity,'agreed_unit_price_cents',r.agreed_unit_price_cents,'completed_at',coalesce(r.completed_at,r.sold_at),'acquisition_id',(SELECT id FROM @a@."CounterpartAcquisition" WHERE lot_id=l.id),'ledger_entry_id',CASE WHEN r.buyer_id=subject THEN e.id ELSE NULL END));
  FOR row IN SELECT to_jsonb(v) FROM @a@."Review" v WHERE reservation_id=r.id LOOP PERFORM @a@.deletion_write_v1('Review',row,NULL); END LOOP;
  FOR row IN SELECT to_jsonb(v) FROM @a@."SaleAllocation" v WHERE transfer_id=tr.id LOOP PERFORM @a@.deletion_write_v1('SaleAllocation',row,NULL); END LOOP;
  FOR row IN SELECT to_jsonb(v) FROM @a@."ReservationAllocation" v WHERE reservation_id=r.id LOOP PERFORM @a@.deletion_write_v1('ReservationAllocation',row,NULL); END LOOP;

  IF r.seller_id=subject AND e.id IS NOT NULL THEN
   FOR row IN SELECT to_jsonb(v) FROM @a@."FinancialCorrection" v WHERE ledger_entry_id=e.id LOOP PERFORM @a@.deletion_write_v1('FinancialCorrection',row,NULL); END LOOP;
   PERFORM @a@.deletion_write_v1('LedgerEntry',to_jsonb(e),NULL);
  END IF;
  IF tr.id IS NOT NULL THEN
   IF r.buyer_id=subject THEN PERFORM @a@.deletion_write_v1('Lot',to_jsonb(l),to_jsonb(l)||jsonb_build_object('source_tx_id',NULL)); END IF;
   PERFORM @a@.deletion_write_v1('Transfer',to_jsonb(tr),NULL);
  END IF;
  FOR row IN SELECT to_jsonb(v) FROM @a@."ReservationRevision" v WHERE reservation_id=r.id LOOP PERFORM @a@.deletion_write_v1('ReservationRevision',row,NULL); END LOOP;
  PERFORM @a@.deletion_write_v1('Reservation',to_jsonb(r),NULL);
  -- Remove every old identity/hash mapping to this terminal chain. Survivor
  -- correction receipts name their own independent ledger/lot and remain.
  FOR row IN SELECT to_jsonb(v) FROM @a@."Outbox" v WHERE effect_id IN (r.id,tr.id,r.created_receipt_id,tr.created_receipt_id) LOOP PERFORM @a@.deletion_write_v1('Outbox',row,NULL); END LOOP;
  FOR row IN SELECT to_jsonb(v) FROM @a@."MutationReceipt" v WHERE resource_id IN (r.id,tr.id) OR id IN (r.created_receipt_id,tr.created_receipt_id) LOOP PERFORM @a@.deletion_write_v1('MutationReceipt',row,NULL); END LOOP;
  last_id:=r.id;
 END LOOP;
 -- Remove compacted terminal roots only after all selected envelopes have been
 -- digest-verified and staged in this same transaction. Their independently
 -- owned ledger/lot corrections remain for bounded cleanup after sealing.
 FOR compact IN SELECT * FROM @a@."CounterpartBusiness" WHERE owner_id=subject AND terminal_effect_id=ANY(roots) ORDER BY terminal_effect_id LOOP
  PERFORM @a@.deletion_forget_v1(ARRAY[compact.id,compact.terminal_effect_id,compact.terminal_transaction_id]);
  PERFORM @a@.deletion_write_v1('CounterpartBusiness',to_jsonb(compact),NULL);
  IF compact.acquisition_id IS NOT NULL THEN
   FOR row IN SELECT to_jsonb(a) FROM @a@."CounterpartAcquisition" a WHERE id=compact.acquisition_id AND owner_id=subject LOOP
    PERFORM @a@.deletion_write_v1('CounterpartAcquisition',row,NULL);
   END LOOP;
  END IF;
  last_id:=compact.terminal_effect_id;
 END LOOP;
 PERFORM @a@.deletion_write_v1('DeletionRecord',to_jsonb(d),to_jsonb(d)||jsonb_build_object('phase','PROJECTING','cursor',coalesce(last_id::text,d.cursor),'checkpoint_version',d.checkpoint_version+1));
 DELETE FROM @g@.deletion_context WHERE xid=pg_current_xact_id();
END $fn$;
REVOKE ALL ON FUNCTION @a@.deletion_facts_v1(uuid,integer),@a@.deletion_evidence_v1(uuid,uuid,bigint,bigint,integer),@a@.deletion_project_v1(uuid,uuid,bigint,bigint,integer,jsonb) FROM PUBLIC;
$ddl$,'@a@',a),'@g@',g),'@j@',j);
END $install$;
DO $install$
DECLARE a text:=pg_catalog.quote_ident(current_schema()); g text:=pg_catalog.quote_ident(current_schema()||'_guard');
BEGIN
EXECUTE pg_catalog.replace(pg_catalog.replace($ddl$
CREATE FUNCTION @a@.deletion_cleanup_v1(subject uuid,run uuid,f bigint,version bigint,lim integer) RETURNS void
 LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE d @a@."DeletionRecord"; c @a@."Conversation"; row jsonb; msg jsonb; entry record; n integer:=0; owner_id uuid; t text; total integer; next_phase text:='PROJECTING';
BEGIN
 IF lim IS NULL OR lim NOT BETWEEN 1 AND 100 THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='INVALID_BATCH_LIMIT'; END IF;
 -- Conversations require survivor locks before the subject record lock.
 d:=@a@.deletion_enter_v1(subject,run,f,version,'PROJECTING',ARRAY(SELECT CASE WHEN buyer_id=subject THEN seller_id ELSE buyer_id END FROM @a@."Conversation" WHERE subject IN (buyer_id,seller_id) ORDER BY id LIMIT lim));
 IF EXISTS(SELECT 1 FROM @a@."Reservation" WHERE subject IN (seller_id,buyer_id)) THEN RAISE EXCEPTION USING ERRCODE='55000',MESSAGE='DELETION_TERMINAL_REMAINING'; END IF;
 IF EXISTS(SELECT 1 FROM @a@."CounterpartBusiness" b WHERE b.owner_id=subject) THEN RAISE EXCEPTION USING ERRCODE='55000',MESSAGE='DELETION_TERMINAL_REMAINING'; END IF;
 FOR c IN SELECT * FROM @a@."Conversation" WHERE subject IN (buyer_id,seller_id) ORDER BY id LIMIT lim LOOP
  SELECT (SELECT count(*) FROM @a@."Message" WHERE conversation_id=c.id)+
   (SELECT count(*) FROM @a@."MutationReceipt" WHERE resource_id=c.id OR resource_id IN (SELECT id FROM @a@."Message" WHERE conversation_id=c.id))+
   (SELECT count(*) FROM @a@."Outbox" WHERE effect_id=c.id OR effect_id IN (SELECT id FROM @a@."Message" WHERE conversation_id=c.id)) INTO total;
  IF total>1000 THEN RAISE EXCEPTION USING ERRCODE='54000',MESSAGE='DELETION_DEPENDENT_LIMIT'; END IF;
  PERFORM @a@.deletion_forget_v1(ARRAY[c.id]||ARRAY(SELECT id FROM @a@."Message" WHERE conversation_id=c.id));
  owner_id:=CASE WHEN c.buyer_id=subject THEN c.seller_id ELSE c.buyer_id END;
  PERFORM @a@.deletion_write_v1('CounterpartConversation',NULL,jsonb_build_object('id',c.id,'owner_id',owner_id,'owner_role',CASE WHEN c.buyer_id=subject THEN 'SELLER' ELSE 'BUYER' END,'variant_id',(SELECT variant_id FROM @a@."Listing" WHERE id=c.listing_id),'created_at',clock_timestamp()));
  FOR msg IN SELECT to_jsonb(m) FROM @a@."Message" m WHERE conversation_id=c.id ORDER BY created_at,id LOOP
   PERFORM @a@.deletion_write_v1('CounterpartMessage',NULL,jsonb_build_object('id',msg->'id','conversation_id',c.id,'author_kind',CASE WHEN coalesce((msg->>'sender_id')::uuid,c.buyer_id)=owner_id THEN 'OWNER' ELSE 'DELETED_COUNTERPARTY' END,'kind',CASE WHEN coalesce((msg->>'sender_id')::uuid,c.buyer_id)=owner_id THEN msg->>'kind' ELSE 'NEUTRAL' END,'body',CASE WHEN (msg->>'sender_id')::uuid=owner_id THEN msg->'body' ELSE 'null'::jsonb END,'created_at',msg->'created_at'));
  END LOOP;
  FOR row IN SELECT to_jsonb(w) FROM @a@."ReadWatermark" w WHERE conversation_id=c.id LOOP
   IF (row->>'user_id')::uuid=owner_id THEN PERFORM @a@.deletion_write_v1('CounterpartReadWatermark',NULL,jsonb_build_object('owner_id',owner_id,'conversation_id',c.id,'last_read_message_id',row->'last_read_message_id')); END IF;
   PERFORM @a@.deletion_write_v1('ReadWatermark',row,NULL);
  END LOOP;
  FOR row IN SELECT to_jsonb(o) FROM @a@."Outbox" o WHERE effect_id=c.id OR effect_id IN (SELECT id FROM @a@."Message" WHERE conversation_id=c.id) LOOP PERFORM @a@.deletion_write_v1('Outbox',row,NULL); END LOOP;
  FOR row IN SELECT to_jsonb(mr) FROM @a@."MutationReceipt" mr WHERE resource_id=c.id OR resource_id IN (SELECT id FROM @a@."Message" WHERE conversation_id=c.id) LOOP PERFORM @a@.deletion_write_v1('MutationReceipt',row,NULL); END LOOP;
  FOR row IN SELECT to_jsonb(m) FROM @a@."Message" m WHERE conversation_id=c.id LOOP PERFORM @a@.deletion_write_v1('Message',row,NULL); END LOOP;
  PERFORM @a@.deletion_write_v1('Conversation',to_jsonb(c),NULL);
  n:=n+1;
 END LOOP;
 IF n=0 THEN
  -- One fixed category per batch. Root and child rows have independent bounds;
  PERFORM @a@.deletion_forget_v1(ARRAY[subject]);
  -- neither a large account nor a hot message thread creates an unbounded tx.
  FOR entry IN SELECT * FROM (VALUES
   (1,'Session','user_id=$1'),(2,'AuthToken','user_id=$1'),
   (3,'ModerationAction','operator_id=$1 OR report_id IN (SELECT id FROM @a@."Report" WHERE reporter_id=$1)'),
   (4,'Report','reporter_id=$1'),(5,'Reference','author_id=$1 OR subject_id=$1'),
   (6,'CounterpartReadWatermark','owner_id=$1'),
   (7,'CounterpartMessage','conversation_id IN (SELECT id FROM @a@."CounterpartConversation" WHERE owner_id=$1)'),
   (8,'CounterpartConversation','owner_id=$1'),(9,'CounterpartBusiness','owner_id=$1'),(10,'CounterpartAcquisition','owner_id=$1'),
   (11,'ListingPhoto','listing_id IN (SELECT id FROM @a@."Listing" WHERE seller_id=$1)'),
   (12,'Listing','seller_id=$1'),(13,'CostCorrection','actor_id=$1'),(14,'FinancialCorrection','actor_id=$1'),
   (15,'StockAdjustmentAllocation','adjustment_id IN (SELECT id FROM @a@."StockAdjustment" WHERE user_id=$1)'),
   (16,'StockAdjustment','user_id=$1'),(17,'LedgerEntry','user_id=$1'),(18,'Lot','user_id=$1'),
   (19,'KeepOverride','user_id=$1'),(20,'VariantPolicy','user_id=$1'),
   (21,'MutationReceipt','principal_id IN (SELECT id FROM @a@."MutationPrincipal" WHERE user_id=$1)'),
   (22,'MutationPrincipal','user_id=$1'),(23,'StockVersion','user_id=$1')) AS categories(ordinal,relation_name,predicate) ORDER BY ordinal LOOP
   FOR row IN EXECUTE format('SELECT to_jsonb(v) FROM @a@.%I v WHERE %s ORDER BY to_jsonb(v)::text LIMIT least($2,1)',entry.relation_name,entry.predicate) USING subject,lim LOOP
    IF entry.relation_name IN ('Listing','Lot','StockVersion') THEN
     PERFORM pg_advisory_xact_lock(hashtextextended(subject::text||':'||(row->>'variant_id'),0));
     PERFORM 1 FROM @a@."StockVersion" WHERE user_id=subject AND variant_id=(row->>'variant_id')::uuid FOR UPDATE;
    END IF;
    IF row->>'id' IS NOT NULL THEN PERFORM @a@.deletion_forget_v1(ARRAY[(row->>'id')::uuid]); END IF;
    IF entry.relation_name='ListingPhoto' THEN
     -- The legacy storage key embeds owner/listing IDs. Never copy it into a
     -- rewindable queue. The external inventory adapter must resolve BOTH key
     -- versions by the opaque photo handle; unavailable inventory stays sealed.
     PERFORM @a@.deletion_write_v1('PhysicalCleanupQueue',NULL,jsonb_build_object('id',gen_random_uuid(),'kind','OBJECT','opaque_ref',row->>'id','cutoff',clock_timestamp(),'state','PENDING','next_attempt',clock_timestamp(),'run_id',NULL,'lease_until',NULL,'fence',0,'attempts',0,'last_error',NULL));
    END IF;
    IF entry.relation_name='MutationReceipt' THEN
     IF (SELECT count(*) FROM @a@."Outbox" WHERE effect_id=(row->>'resource_id')::uuid OR effect_id=(row->>'id')::uuid)>1000 THEN RAISE EXCEPTION USING ERRCODE='54000',MESSAGE='DELETION_DEPENDENT_LIMIT'; END IF;
     FOR msg IN SELECT to_jsonb(o) FROM @a@."Outbox" o WHERE o.effect_id=(row->>'resource_id')::uuid OR o.effect_id=(row->>'id')::uuid LOOP PERFORM @a@.deletion_write_v1('Outbox',msg,NULL); END LOOP;
    END IF;
    IF entry.relation_name<>'Report' THEN PERFORM @a@.deletion_write_v1(entry.relation_name,row,NULL); END IF; n:=n+1;
   END LOOP;
   IF n>0 THEN EXIT; END IF;
  END LOOP;
  IF n=0 THEN next_phase:='RECONCILING'; END IF;
 END IF;
 PERFORM @a@.deletion_write_v1('DeletionRecord',to_jsonb(d),to_jsonb(d)||jsonb_build_object('phase',next_phase,'checkpoint_version',d.checkpoint_version+1,'cursor',NULL));
 DELETE FROM @g@.deletion_context WHERE xid=pg_current_xact_id();
END $fn$;
REVOKE ALL ON FUNCTION @a@.deletion_cleanup_v1(uuid,uuid,bigint,bigint,integer) FROM PUBLIC;
$ddl$,'@a@',a),'@g@',g);
END $install$;
DO $install$
DECLARE a text:=pg_catalog.quote_ident(current_schema()); g text:=pg_catalog.quote_ident(current_schema()||'_guard');
BEGIN
EXECUTE pg_catalog.replace(pg_catalog.replace($ddl$
-- The private proposal column was created with the context for predicate
-- compilation; it is also used by the closed detached MessageRead recipe.
CREATE FUNCTION @a@.deletion_inventory_v1(subject uuid) RETURNS jsonb
 LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE item record; remains boolean;
BEGIN
 IF (SELECT count(*)>1000 OR coalesce(sum(octet_length(encrypted_payload)),0)>16777216 FROM @a@."DeletionEnvelope" WHERE subject_id=subject)
 THEN RAISE EXCEPTION USING ERRCODE='54000',MESSAGE='DELETION_FINALIZATION_CAPACITY'; END IF;
 IF NOT EXISTS(SELECT 1 FROM @a@."User" WHERE id=subject AND disabled_at IS NOT NULL AND email_norm IS NULL AND password_hash IS NULL AND google_sub IS NULL AND auth_provider IS NULL AND NOT operator)
 THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='DELETION_ACCESS_REMAINS'; END IF;
 FOR item IN SELECT * FROM (VALUES
  ('Session','user_id=$1'),('AuthToken','user_id=$1'),('UserProfile','user_id=$1'),('ShareSetting','user_id=$1'),('PreferredGame','user_id=$1'),
  ('Reservation','seller_id=$1 OR buyer_id=$1'),('ReservationRevision','actor_id=$1'),('ReservationAllocation','seller_id=$1'),
  ('Transfer','from_user_id=$1 OR to_user_id=$1'),('Lot','user_id=$1'),('LedgerEntry','user_id=$1'),('Listing','seller_id=$1'),
  ('CostCorrection','actor_id=$1'),('FinancialCorrection','actor_id=$1'),('StockAdjustment','actor_id=$1 OR user_id=$1'),
  ('KeepOverride','user_id=$1'),('VariantPolicy','user_id=$1'),('StockVersion','user_id=$1'),
  ('Conversation','seller_id=$1 OR buyer_id=$1'),('Message','sender_id=$1'),('ReadWatermark','user_id=$1'),('Reference','author_id=$1 OR subject_id=$1'),
  ('Review','reviewer_id=$1'),('Report','reporter_id=$1 OR target_id=$1'),('ModerationAction','operator_id=$1'),('MutationPrincipal','user_id=$1'),
  ('CounterpartBusiness','owner_id=$1'),('CounterpartAcquisition','owner_id=$1'),('CounterpartConversation','owner_id=$1'),('CounterpartReadWatermark','owner_id=$1'))s(rel,predicate) LOOP
  EXECUTE format('SELECT EXISTS(SELECT 1 FROM @a@.%I WHERE %s)',item.rel,item.predicate) INTO remains USING subject;
  IF remains THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='DELETION_RAW_REMAINS'; END IF;
 END LOOP;
 RETURN (SELECT jsonb_build_object('reconciliation_digest',encode(sha256(convert_to(coalesce(jsonb_agg(jsonb_build_array(opaque_evidence_id,key_ref,encode(sha256(encrypted_payload),'hex')) ORDER BY opaque_evidence_id),'[]'::jsonb)::text,'UTF8')),'hex'),
  'key_refs',coalesce((SELECT jsonb_agg(key_ref ORDER BY key_ref) FROM (SELECT DISTINCT key_ref FROM @a@."DeletionEnvelope" WHERE subject_id=subject)s),'[]'::jsonb))
  FROM @a@."DeletionEnvelope" WHERE subject_id=subject);
END $fn$;
CREATE FUNCTION @a@.deletion_reconcile_v1(subject uuid,run uuid,f bigint,version bigint) RETURNS jsonb
 LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE inventory jsonb;
BEGIN
 PERFORM @a@.deletion_enter_v1(subject,run,f,version,'RECONCILING',ARRAY[]::uuid[]);
 inventory:=@a@.deletion_inventory_v1(subject);
 DELETE FROM @g@.deletion_context WHERE xid=pg_current_xact_id();
 RETURN inventory;
END $fn$;
CREATE FUNCTION @a@.deletion_propose_v1(subject uuid,run uuid,f bigint,version bigint) RETURNS jsonb
 LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE candidate jsonb; effective timestamptz; deadline timestamptz;
BEGIN
 PERFORM @a@.deletion_enter_v1(subject,run,f,version,'RECONCILING',ARRAY[]::uuid[]);
 candidate:=@a@.deletion_inventory_v1(subject);
 IF EXISTS(SELECT 1 FROM @a@."RestoreSuppression" WHERE subject_id=subject) THEN RAISE EXCEPTION USING ERRCODE='55000',MESSAGE='RESTORE_SUPPRESSION_REQUIRED'; END IF;
 effective:=clock_timestamp();deadline:=((effective AT TIME ZONE 'UTC')+interval '6 months') AT TIME ZONE 'UTC';
 candidate:=candidate||jsonb_build_object('subject_id',subject,'event_id',gen_random_uuid(),'effective_deleted_at',to_char(effective AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),'purge_at',to_char(deadline AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'));
 UPDATE @g@.deletion_context SET proposal=candidate WHERE xid=pg_current_xact_id();
 RETURN candidate;
END $fn$;
CREATE FUNCTION @a@.deletion_finalize_v1(subject uuid,event uuid) RETURNS void
 LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE d @a@."DeletionRecord"; p jsonb; row jsonb;
BEGIN
 SELECT proposal INTO p FROM @g@.deletion_context WHERE xid=pg_current_xact_id() AND backend=pg_backend_pid() AND login=session_user AND subject_id=subject AND phase='RECONCILING';
 IF p IS NULL OR (p->>'event_id')::uuid IS DISTINCT FROM event THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='FINALIZATION_PROPOSAL_REQUIRED'; END IF;
 SELECT * INTO d FROM @a@."DeletionRecord" WHERE subject_id=subject;
 IF d.phase<>'RECONCILING' OR d.lease_until<=clock_timestamp() OR d.failure_status IS NOT NULL OR (SELECT @a@.deletion_inventory_v1(subject)) IS DISTINCT FROM (p-ARRAY['subject_id','event_id','effective_deleted_at','purge_at'])
 THEN RAISE EXCEPTION USING ERRCODE='40001',MESSAGE='RECONCILIATION_CHANGED'; END IF;
 FOR row IN SELECT to_jsonb(v) FROM @a@."DeletionEnvelope" v WHERE subject_id=subject ORDER BY opaque_evidence_id LOOP
  PERFORM @a@.deletion_write_v1('RetainedEvidence',NULL,jsonb_build_object('subject_id',subject,'evidence_kind','BUSINESS_MINIMUM_V1','opaque_evidence_id',row->'opaque_evidence_id','encrypted_payload',row->'encrypted_payload','key_ref',row->'key_ref','purge_at',(p->>'purge_at')::timestamptz));
  PERFORM @a@.deletion_write_v1('DeletionEnvelope',row,NULL);
 END LOOP;
 PERFORM @a@.deletion_write_v1('FinalizationJournalEvent',NULL,jsonb_build_object('event_id',event,'subject_id',subject,'effective_deleted_at',(p->>'effective_deleted_at')::timestamptz,'purge_at',(p->>'purge_at')::timestamptz,'status','PENDING','attempts',0,'next_attempt',NULL,'fence',0,'run_id',NULL,'lease_until',NULL,'last_error',NULL));
 PERFORM @a@.deletion_write_v1('DeletionRecord',to_jsonb(d),to_jsonb(d)||jsonb_build_object('phase','DELETED_COMPLETE','effective_deleted_at',(p->>'effective_deleted_at')::timestamptz,'purge_at',(p->>'purge_at')::timestamptz,'finalization_event_id',event,'reconciliation_digest',p->'reconciliation_digest','checkpoint_version',d.checkpoint_version+1));
 DELETE FROM @g@.deletion_context WHERE xid=pg_current_xact_id();
END $fn$;
REVOKE ALL ON FUNCTION @a@.deletion_inventory_v1(uuid),@a@.deletion_reconcile_v1(uuid,uuid,bigint,bigint),@a@.deletion_propose_v1(uuid,uuid,bigint,bigint),@a@.deletion_finalize_v1(uuid,uuid) FROM PUBLIC;
$ddl$,'@a@',a),'@g@',g);
END $install$;
DO $install$
DECLARE a text:=pg_catalog.quote_ident(current_schema()); g text:=pg_catalog.quote_ident(current_schema()||'_guard'); j text:=pg_catalog.quote_ident(current_schema()||'_jobs');
BEGIN
EXECUTE pg_catalog.replace(pg_catalog.replace(pg_catalog.replace($ddl$
CREATE FUNCTION @a@.deletion_read_v1(subject uuid) RETURNS jsonb
 LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE result jsonb;
BEGIN
 IF NOT EXISTS(SELECT 1 FROM @j@.subject_capability WHERE login=session_user AND subject_id=subject)
  OR NOT EXISTS(SELECT 1 FROM @g@.command WHERE login=session_user AND command='DeletionStep.v1' AND recipe='SUBJECT_EFFECT' AND revision=1)
 THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='FORBIDDEN'; END IF;
 SELECT jsonb_build_object('subject_id',d.subject_id,'phase',d.phase,'cursor',d.cursor,'checkpoint_version',d.checkpoint_version::text,'run_id',d.run_id,'fence',d.fence::text,'failure_status',d.failure_status,
  'effective_deleted_at',to_char(d.effective_deleted_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),'purge_at',to_char(d.purge_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),'finalization_event_id',d.finalization_event_id)
 INTO result FROM @a@."DeletionRecord" d WHERE subject_id=subject FOR UPDATE;
 IF result IS NULL THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='FORBIDDEN'; END IF;
 RETURN result;
END $fn$;
CREATE FUNCTION @a@.deletion_quarantine_v1(subject uuid,run uuid,f bigint,version bigint,proposal jsonb) RETURNS void
 LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE d @a@."DeletionRecord";
BEGIN
 d:=@a@.deletion_enter_v1(subject,run,f,version,'RECONCILING',ARRAY[]::uuid[]);
 IF (proposal->>'subject_id')::uuid IS DISTINCT FROM subject THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='FORBIDDEN'; END IF;
 -- QUARANTINED is a proposal reconciliation ledger, never a deliverable
 -- committed finalization. The subject completion timestamps remain NULL.
 PERFORM @a@.deletion_write_v1('FinalizationJournalEvent',NULL,jsonb_build_object('event_id',(proposal->>'event_id')::uuid,'subject_id',subject,'effective_deleted_at',(proposal->>'effective_deleted_at')::timestamptz,'purge_at',(proposal->>'purge_at')::timestamptz,'status','QUARANTINED','attempts',0,'next_attempt',NULL,'fence',0,'run_id',NULL,'lease_until',NULL,'last_error',NULL));
 PERFORM @a@.deletion_write_v1('DeletionRecord',to_jsonb(d),to_jsonb(d)||jsonb_build_object('failure_status','QUARANTINED','last_error','FINALIZATION_RECONCILIATION_REQUIRED','checkpoint_version',d.checkpoint_version+1));
 DELETE FROM @g@.deletion_context WHERE xid=pg_current_xact_id();
END $fn$;
REVOKE ALL ON FUNCTION @a@.deletion_read_v1(uuid),@a@.deletion_quarantine_v1(uuid,uuid,bigint,bigint,jsonb) FROM PUBLIC;
$ddl$,'@a@',a),'@g@',g),'@j@',j);
END $install$;
DO $install$
DECLARE a text:=pg_catalog.quote_ident(current_schema()); g text:=pg_catalog.quote_ident(current_schema()||'_guard'); j text:=pg_catalog.quote_ident(current_schema()||'_jobs');
BEGIN
EXECUTE pg_catalog.replace(pg_catalog.replace(pg_catalog.replace($ddl$
CREATE FUNCTION @a@.detached_ack_v1(actor uuid,sid uuid,conversation uuid,message uuid,delivery_key text) RETURNS uuid
 LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE pid uuid; receipt uuid:=gen_random_uuid(); hash text; accepted @a@."MutationReceipt"; before_row jsonb; after_row jsonb; latest uuid;
BEGIN
 IF current_setting('transaction_isolation')<>'read committed' OR octet_length(delivery_key) NOT BETWEEN 1 AND 128 OR delivery_key IS NULL
  OR NOT EXISTS(SELECT 1 FROM @g@.command WHERE login=session_user AND command='MessageRead.v1' AND recipe='MESSAGE' AND revision=1)
  OR EXISTS(SELECT 1 FROM @g@.context WHERE xid=pg_current_xact_id()) OR EXISTS(SELECT 1 FROM @g@.deletion_context WHERE xid=pg_current_xact_id()) OR EXISTS(SELECT 1 FROM @j@.context WHERE xid=pg_current_xact_id())
 THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='FORBIDDEN'; END IF;
 PERFORM id FROM @a@."User" WHERE id=actor AND disabled_at IS NULL FOR UPDATE;
 IF NOT FOUND OR NOT EXISTS(SELECT 1 FROM @a@."Session" WHERE id=sid AND user_id=actor AND revoked_at IS NULL AND expires_at>clock_timestamp()) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='FORBIDDEN'; END IF;
 PERFORM id FROM @a@."CounterpartConversation" WHERE id=conversation AND owner_id=actor FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='NOT_FOUND'; END IF;
 SELECT id INTO pid FROM @a@."MutationPrincipal" WHERE user_id=actor;
 hash:=encode(sha256(convert_to(jsonb_build_object('conversation_id',conversation,'last_read_message_id',message)::text,'UTF8')),'hex');
 SELECT * INTO accepted FROM @a@."MutationReceipt" WHERE principal_id=pid AND command='MessageRead.v1' AND client_key=delivery_key;
 IF FOUND THEN
  IF accepted.payload_hash<>hash THEN RAISE EXCEPTION USING ERRCODE='23505',MESSAGE='IDEMPOTENCY_CONFLICT'; END IF;
  RETURN accepted.id;
 END IF;
 IF NOT EXISTS(SELECT 1 FROM @a@."CounterpartMessage" WHERE id=message AND conversation_id=conversation AND author_kind<>'OWNER') THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='NOT_FOUND'; END IF;
 INSERT INTO @g@.deletion_context(xid,backend,login,subject_id,fence,phase,proposal) VALUES(pg_current_xact_id(),pg_backend_pid(),session_user,actor,0,'DETACHED_ACK',jsonb_build_object('conversation_id',conversation));
 IF pid IS NULL THEN
  pid:=gen_random_uuid();PERFORM @a@.deletion_write_v1('MutationPrincipal',NULL,jsonb_build_object('id',pid,'kind','USER','user_id',actor,'service_name',NULL));
 END IF;
 SELECT to_jsonb(w) INTO before_row FROM @a@."CounterpartReadWatermark" w WHERE owner_id=actor AND conversation_id=conversation;
 SELECT m.id INTO latest FROM @a@."CounterpartMessage" m WHERE m.id=message OR m.id=(before_row->>'last_read_message_id')::uuid ORDER BY m.created_at DESC,m.id DESC LIMIT 1;
 after_row:=jsonb_build_object('owner_id',actor,'conversation_id',conversation,'last_read_message_id',latest);
 IF after_row IS DISTINCT FROM before_row THEN PERFORM @a@.deletion_write_v1('CounterpartReadWatermark',before_row,after_row); END IF;
 PERFORM @a@.deletion_write_v1('MutationReceipt',NULL,jsonb_build_object('id',receipt,'principal_id',pid,'command','MessageRead.v1','client_key',delivery_key,'payload_hash',hash,'resource_kind','CounterpartReadWatermark','resource_id',conversation,'result_version',0,'outcome','ACCEPTED','created_at',clock_timestamp()));
 DELETE FROM @g@.deletion_context WHERE xid=pg_current_xact_id();
 RETURN receipt;
END $fn$;
REVOKE ALL ON FUNCTION @a@.detached_ack_v1(uuid,uuid,uuid,uuid,text) FROM PUBLIC;
$ddl$,'@a@',a),'@g@',g),'@j@',j);
END $install$;
DO $install$
DECLARE a text:=pg_catalog.quote_ident(current_schema()); g text:=pg_catalog.quote_ident(current_schema()||'_guard');
BEGIN
EXECUTE pg_catalog.replace(pg_catalog.replace($ddl$
CREATE FUNCTION @a@.deletion_lifecycle_v1() RETURNS trigger LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
BEGIN
 IF EXISTS(SELECT 1 FROM @g@.deletion_context WHERE xid=pg_current_xact_id()) THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='DELETION_CONTEXT_NOT_CLOSED'; END IF;
 RETURN NULL;
END $fn$;
CREATE CONSTRAINT TRIGGER deletion_context_closed AFTER INSERT OR UPDATE OR DELETE ON @g@.deletion_context DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION @a@.deletion_lifecycle_v1();
REVOKE ALL ON FUNCTION @a@.deletion_lifecycle_v1() FROM PUBLIC;
$ddl$,'@a@',a),'@g@',g);
END $install$;
DO $install$
DECLARE a text:=pg_catalog.quote_ident(current_schema());
BEGIN
EXECUTE replace($ddl$
CREATE FUNCTION @a@.deletion_forget_v1(targets uuid[]) RETURNS void LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE reports uuid[]; actions uuid[]; receipts uuid[]; row jsonb; total bigint;
BEGIN
 IF cardinality(targets)>1001 THEN RAISE EXCEPTION USING ERRCODE='54000',MESSAGE='DELETION_DEPENDENT_LIMIT'; END IF;
 SELECT array_agg(id) INTO reports FROM @a@."Report" WHERE target_id=ANY(targets) OR id=ANY(targets);
 SELECT array_agg(id) INTO actions FROM @a@."ModerationAction" WHERE report_id=ANY(reports);
 SELECT array_agg(id) INTO receipts FROM @a@."MutationReceipt" WHERE resource_id=ANY(reports||actions);
 total:=coalesce(cardinality(reports),0)+coalesce(cardinality(actions),0)+coalesce(cardinality(receipts),0)+(SELECT count(*) FROM @a@."Outbox" WHERE effect_id=ANY(reports||actions||receipts));
 IF total>1000 THEN RAISE EXCEPTION USING ERRCODE='54000',MESSAGE='DELETION_DEPENDENT_LIMIT'; END IF;
 FOR row IN SELECT to_jsonb(v) FROM @a@."Outbox" v WHERE effect_id=ANY(reports||actions||receipts) LOOP PERFORM @a@.deletion_write_v1('Outbox',row,NULL); END LOOP;
 FOR row IN SELECT to_jsonb(v) FROM @a@."ModerationAction" v WHERE id=ANY(actions) LOOP PERFORM @a@.deletion_write_v1('ModerationAction',row,NULL); END LOOP;
 FOR row IN SELECT to_jsonb(v) FROM @a@."Report" v WHERE id=ANY(reports) LOOP PERFORM @a@.deletion_write_v1('Report',row,NULL); END LOOP;
 FOR row IN SELECT to_jsonb(v) FROM @a@."MutationReceipt" v WHERE id=ANY(receipts) LOOP PERFORM @a@.deletion_write_v1('MutationReceipt',row,NULL); END LOOP;
END $fn$;
REVOKE ALL ON FUNCTION @a@.deletion_forget_v1(uuid[]) FROM PUBLIC;
$ddl$,'@a@',a);
END $install$;
DO $install$
DECLARE a text:=pg_catalog.quote_ident(current_schema()); g text:=pg_catalog.quote_ident(current_schema()||'_guard');
BEGIN
EXECUTE replace(replace($ddl$
CREATE FUNCTION @a@.deletion_acquire_v1(subject uuid) RETURNS void LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE d @a@."DeletionRecord";
BEGIN
 IF NOT EXISTS(SELECT 1 FROM @g@.command WHERE login=session_user AND command='DeletionStep.v1' AND recipe='SUBJECT_EFFECT' AND revision=1) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='FORBIDDEN'; END IF;
 SELECT * INTO d FROM @a@."DeletionRecord" WHERE subject_id=subject FOR UPDATE;
 IF NOT FOUND OR d.failure_status IS NOT NULL OR d.phase NOT IN ('REQUESTED','ACCESS_DISABLED','PROJECTING','RECONCILING') THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='FORBIDDEN'; END IF;
 IF d.next_attempt>clock_timestamp() THEN RAISE EXCEPTION USING ERRCODE='55000',MESSAGE='DELETION_RETRY_NOT_DUE'; END IF;
 IF d.run_id IS NULL THEN PERFORM * FROM @a@.claim_subject_v1(subject,60);
 ELSIF d.lease_until<=clock_timestamp() THEN PERFORM * FROM @a@.takeover_subject_v1(subject,60);
 ELSE RAISE EXCEPTION USING ERRCODE='55000',MESSAGE='DELETION_BUSY'; END IF;
END $fn$;
CREATE FUNCTION @a@.deletion_failure_v1(subject uuid,run uuid,f bigint,version bigint,code text) RETURNS void LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE d @a@."DeletionRecord"; phase text; attempt integer;
BEGIN
 IF code IS NULL OR code NOT IN ('TRANSIENT','INVARIANT_FAILURE','AUTHORITY_UNAVAILABLE') THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='INVALID_FAILURE_CODE'; END IF;
 SELECT v.phase INTO phase FROM @a@."DeletionRecord" v WHERE subject_id=subject;
 d:=@a@.deletion_enter_v1(subject,run,f,version,phase,ARRAY[]::uuid[]);
 attempt:=d.attempts+1;
 PERFORM @a@.deletion_write_v1('DeletionRecord',to_jsonb(d),to_jsonb(d)||jsonb_build_object('attempts',attempt,'checkpoint_version',d.checkpoint_version+1,'last_error',code,
  'failure_status',CASE WHEN code<>'TRANSIENT' THEN 'QUARANTINED' WHEN attempt>=5 THEN 'RETRY_EXHAUSTED' ELSE NULL END,
  'next_attempt',clock_timestamp()+make_interval(secs=>least(3600,30*power(2,least(attempt,10))*(0.5+random())))));
 DELETE FROM @g@.deletion_context WHERE xid=pg_current_xact_id();
END $fn$;
REVOKE ALL ON FUNCTION @a@.deletion_acquire_v1(uuid),@a@.deletion_failure_v1(uuid,uuid,bigint,bigint,text) FROM PUBLIC;
-- Separate operator authorization, exact failed checkpoint, max5 cumulative
-- attempts. Replay never clears external/finalization ambiguity or deadlines.
CREATE FUNCTION @a@.deletion_replay_v1(subject uuid,run uuid,f bigint,version bigint) RETURNS void LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE d @a@."DeletionRecord";
BEGIN
 IF current_setting('transaction_isolation')<>'read committed'
  OR NOT EXISTS(SELECT 1 FROM @g@.command WHERE login=session_user AND command='DeletionReplay.v1' AND recipe='SUBJECT_EFFECT' AND revision=1)
  OR NOT EXISTS(SELECT 1 FROM @g@.command WHERE login=session_user AND command='DeletionStep.v1' AND recipe='SUBJECT_EFFECT' AND revision=1)
  OR EXISTS(SELECT 1 FROM @g@.context WHERE xid=pg_current_xact_id()) OR EXISTS(SELECT 1 FROM @g@.deletion_context WHERE xid=pg_current_xact_id())
 THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='FORBIDDEN'; END IF;
 PERFORM 1 FROM @a@."User" WHERE id=subject FOR UPDATE;
 SELECT * INTO d FROM @a@."DeletionRecord" WHERE subject_id=subject FOR UPDATE;
 IF NOT FOUND OR d.run_id IS DISTINCT FROM run OR d.fence IS DISTINCT FROM f OR d.checkpoint_version IS DISTINCT FROM version
  OR d.failure_status IS DISTINCT FROM 'QUARANTINED' OR d.last_error IS DISTINCT FROM 'INVARIANT_FAILURE' OR d.attempts>=5
  OR d.phase NOT IN ('ACCESS_DISABLED','PROJECTING') OR d.effective_deleted_at IS NOT NULL OR d.purge_at IS NOT NULL OR d.finalization_event_id IS NOT NULL
 THEN RAISE EXCEPTION USING ERRCODE='40001',MESSAGE='STALE_DELETION_CHECKPOINT'; END IF;
 -- Matching subject capability is still required; replay cannot invent one.
 IF NOT EXISTS(SELECT 1 FROM @a@.deletion_read_v1(subject)) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='FORBIDDEN'; END IF;
 INSERT INTO @g@.deletion_context(xid,backend,login,subject_id,run_id,fence,phase) VALUES(pg_current_xact_id(),pg_backend_pid(),session_user,subject,run,f,'DELETION_REPLAY');
 PERFORM @a@.deletion_write_v1('DeletionRecord',to_jsonb(d),to_jsonb(d)||jsonb_build_object('failure_status',NULL,'last_error',NULL,'next_attempt',NULL,'lease_until',clock_timestamp(),'fence',d.fence+1,'checkpoint_version',d.checkpoint_version+1));
 DELETE FROM @g@.deletion_context WHERE xid=pg_current_xact_id();
END $fn$;
REVOKE ALL ON FUNCTION @a@.deletion_replay_v1(uuid,uuid,bigint,bigint) FROM PUBLIC;
$ddl$,'@a@',a),'@g@',g);
END $install$;
DO $install$
DECLARE a text:=pg_catalog.quote_ident(current_schema()); g text:=pg_catalog.quote_ident(current_schema()||'_guard');
BEGIN
EXECUTE replace(replace($ddl$
CREATE FUNCTION @a@.retention_claim_cleanup_v1(lim integer) RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE v @a@."PhysicalCleanupQueue"; row jsonb; results jsonb:='[]';
BEGIN
 IF lim IS NULL OR lim NOT BETWEEN 1 AND 100 OR NOT EXISTS(SELECT 1 FROM @g@.command WHERE login=session_user AND command='RetentionSweep.v1' AND recipe='SUBJECT_EFFECT' AND revision=1)
  OR EXISTS(SELECT 1 FROM @g@.deletion_context WHERE xid=pg_current_xact_id()) OR EXISTS(SELECT 1 FROM @g@.context WHERE xid=pg_current_xact_id()) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='FORBIDDEN'; END IF;
 INSERT INTO @g@.deletion_context(xid,backend,login,subject_id,fence,phase) VALUES(pg_current_xact_id(),pg_backend_pid(),session_user,gen_random_uuid(),0,'CLEANUP_QUEUE');
 FOR v IN SELECT * FROM @a@."PhysicalCleanupQueue" WHERE cutoff<=clock_timestamp() AND next_attempt<=clock_timestamp()
  AND (state='PENDING' OR (state='RUNNING' AND lease_until<=clock_timestamp())) ORDER BY next_attempt,id LIMIT lim FOR UPDATE SKIP LOCKED LOOP
  row:=to_jsonb(v)||CASE WHEN v.attempts>=5 THEN jsonb_build_object('state','QUARANTINED','last_error','INVARIANT_FAILURE','run_id',NULL,'lease_until',NULL)
   ELSE jsonb_build_object('state','RUNNING','run_id',gen_random_uuid(),'fence',v.fence+1,'attempts',v.attempts+1,'lease_until',clock_timestamp()+interval '60 seconds') END;
  PERFORM @a@.deletion_write_v1('PhysicalCleanupQueue',to_jsonb(v),row);
  IF v.attempts<5 THEN results:=results||jsonb_build_array(row||jsonb_build_object('fence',row->>'fence')); END IF;
 END LOOP;
 DELETE FROM @g@.deletion_context WHERE xid=pg_current_xact_id();
 RETURN results;
END $fn$;
CREATE FUNCTION @a@.retention_finish_cleanup_v1(id uuid,run uuid,f bigint,success boolean,code text) RETURNS void LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE v @a@."PhysicalCleanupQueue"; row jsonb;
BEGIN
 IF success IS NULL OR (NOT success AND (code IS NULL OR code NOT IN ('TRANSIENT','UNAVAILABLE','INVARIANT_FAILURE')))
  OR NOT EXISTS(SELECT 1 FROM @g@.command WHERE login=session_user AND command='RetentionSweep.v1' AND recipe='SUBJECT_EFFECT' AND revision=1)
  OR EXISTS(SELECT 1 FROM @g@.deletion_context WHERE xid=pg_current_xact_id()) OR EXISTS(SELECT 1 FROM @g@.context WHERE xid=pg_current_xact_id()) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='FORBIDDEN'; END IF;
 SELECT * INTO v FROM @a@."PhysicalCleanupQueue" q WHERE q.id=retention_finish_cleanup_v1.id FOR UPDATE;
 IF NOT FOUND OR v.state<>'RUNNING' OR v.run_id IS DISTINCT FROM run OR v.fence IS DISTINCT FROM f OR v.lease_until<=clock_timestamp() THEN RAISE EXCEPTION USING ERRCODE='40001',MESSAGE='STALE_CLEANUP_FENCE'; END IF;
 INSERT INTO @g@.deletion_context(xid,backend,login,subject_id,fence,phase) VALUES(pg_current_xact_id(),pg_backend_pid(),session_user,gen_random_uuid(),0,'CLEANUP_QUEUE');
 row:=to_jsonb(v)||jsonb_build_object('state',CASE WHEN success THEN 'DONE' WHEN code='INVARIANT_FAILURE' OR v.attempts>=5 THEN 'QUARANTINED' ELSE 'PENDING' END,
  'last_error',CASE WHEN success THEN NULL ELSE code END,'lease_until',NULL,'next_attempt',clock_timestamp()+make_interval(secs=>least(3600,30*power(2,v.attempts)*(0.5+random()))));
 PERFORM @a@.deletion_write_v1('PhysicalCleanupQueue',to_jsonb(v),row);
 DELETE FROM @g@.deletion_context WHERE xid=pg_current_xact_id();
END $fn$;
REVOKE ALL ON FUNCTION @a@.retention_claim_cleanup_v1(integer),@a@.retention_finish_cleanup_v1(uuid,uuid,bigint,boolean,text) FROM PUBLIC;
$ddl$,'@a@',a),'@g@',g);
END $install$;
-- r3: delivery metadata is mutable only through fenced recipes. Event identity
-- and its microsecond timestamps never change. No raw LOGIN grants are needed.
ALTER TABLE "FinalizationJournalEvent"
 ADD COLUMN fence bigint NOT NULL DEFAULT 0 CHECK(fence>=0),
 ADD COLUMN run_id uuid, ADD COLUMN lease_until timestamptz(6),
 ADD COLUMN last_error text CHECK(last_error IN ('TRANSIENT','UNAVAILABLE','INVARIANT_FAILURE'));
CREATE INDEX journal_delivery ON "FinalizationJournalEvent"(status,next_attempt,event_id);
CREATE TABLE "RetentionReadAudit" (
 id uuid PRIMARY KEY, subject_id uuid NOT NULL, opaque_evidence_id uuid NOT NULL,
 request_id uuid NOT NULL, reader text NOT NULL, read_at timestamptz(6) NOT NULL, transaction_id xid8 NOT NULL,
 UNIQUE(reader,request_id));
CREATE TABLE "RetentionInventorySeal" (
 subject_id uuid PRIMARY KEY REFERENCES "DeletionRecord", manifest_digest text NOT NULL CHECK(manifest_digest ~ '^[0-9a-f]{64}$'),
 verified_at timestamptz(6) NOT NULL, item_count integer NOT NULL CHECK(item_count BETWEEN 0 AND 100));
CREATE TABLE "RestoreSuppression" (
 subject_id uuid PRIMARY KEY REFERENCES "User", event_id uuid NOT NULL UNIQUE,
 effective_deleted_at timestamptz(6) NOT NULL, purge_at timestamptz(6) NOT NULL,
 status text NOT NULL CHECK(status IN ('SCRUBBING','APPLIED')),
 CHECK(purge_at=((effective_deleted_at AT TIME ZONE 'UTC')+interval '6 months') AT TIME ZONE 'UTC'));
REVOKE ALL ON "RetentionReadAudit","RetentionInventorySeal","RestoreSuppression" FROM PUBLIC;
DO $install$
DECLARE t text;
BEGIN
 FOREACH t IN ARRAY ARRAY['RetentionReadAudit','RetentionInventorySeal','RestoreSuppression'] LOOP
  EXECUTE format('CREATE TRIGGER guard_admit BEFORE INSERT OR UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION %I.admit_v1()',t,current_schema()||'_guard');
 END LOOP;
 CREATE TRIGGER immutable_evidence BEFORE UPDATE OR DELETE ON "RetentionReadAudit" FOR EACH ROW EXECUTE FUNCTION immutable_evidence();
END $install$;
DO $install$
DECLARE a text:=quote_ident(current_schema()); g text:=quote_ident(current_schema()||'_guard'); j text:=quote_ident(current_schema()||'_jobs');
BEGIN
EXECUTE replace(replace(replace($ddl$
-- Internal entry is never executable by a LOGIN. Registered command + optional
-- subject capability, no caller-selected relation/operation/context or GUC.
CREATE FUNCTION @a@.retention_enter_v1(subject uuid,kind text) RETURNS void LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE cmd text;
BEGIN
 cmd:=CASE kind WHEN 'RETENTION_READ' THEN 'RetentionRead.v1' WHEN 'RETENTION_JOURNAL' THEN 'RetentionJournal.v1' WHEN 'RETENTION_INVENTORY' THEN 'RetentionInventory.v1' WHEN 'RETENTION_PURGE' THEN 'RetentionSweep.v1' WHEN 'RESTORE_SUPPRESSION' THEN 'RestoreSuppression.v1' END;
 IF current_setting('transaction_isolation')<>'read committed' OR cmd IS NULL OR subject IS NULL
  OR NOT EXISTS(SELECT 1 FROM @g@.command WHERE login=session_user AND command=cmd AND recipe='SUBJECT_EFFECT' AND revision=1)
  OR (kind='RETENTION_READ' AND NOT EXISTS(SELECT 1 FROM @j@.subject_capability WHERE login=session_user AND subject_id=subject))
  OR EXISTS(SELECT 1 FROM @g@.context WHERE xid=pg_current_xact_id()) OR EXISTS(SELECT 1 FROM @j@.context WHERE xid=pg_current_xact_id()) OR EXISTS(SELECT 1 FROM @g@.deletion_context WHERE xid=pg_current_xact_id())
 THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='FORBIDDEN'; END IF;
 INSERT INTO @g@.deletion_context(xid,backend,login,subject_id,fence,phase) VALUES(pg_current_xact_id(),pg_backend_pid(),session_user,subject,0,kind);
END $fn$;
-- Audit intent in its own committed transaction before any ciphertext delivery.
-- A same-transaction read is denied, so ROLLBACK cannot erase its audit trail.
CREATE FUNCTION @a@.retention_cutoff_v1(subject_deadline timestamptz,evidence_deadline timestamptz) RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE observed timestamptz:=clock_timestamp();
BEGIN
 -- g02-key-access-r1: a mismatched compartment is not trusted authority.
 -- Equality at the committed cutoff denies; transaction-start time is unsafe.
 RETURN coalesce(subject_deadline=evidence_deadline AND observed<subject_deadline AND observed<evidence_deadline,false);
END $fn$;
CREATE FUNCTION @a@.retention_audit_v1(subject uuid,evidence uuid,request uuid) RETURNS uuid LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE d @a@."DeletionRecord"; e @a@."RetainedEvidence"; id uuid:=gen_random_uuid();
BEGIN
 PERFORM @a@.retention_enter_v1(subject,'RETENTION_READ');
 IF request IS NULL OR evidence IS NULL THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='INVALID_READ_REQUEST'; END IF;
 SELECT * INTO d FROM @a@."DeletionRecord" WHERE subject_id=subject FOR SHARE;
 SELECT * INTO e FROM @a@."RetainedEvidence" WHERE subject_id=subject AND opaque_evidence_id=evidence;
 IF d.phase IS DISTINCT FROM 'DELETED_COMPLETE' OR e.subject_id IS NULL OR NOT (clock_timestamp()<d.purge_at AND clock_timestamp()<e.purge_at)
 THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='RETAINED_READ_DENIED'; END IF;
 IF NOT @a@.retention_cutoff_v1(d.purge_at,e.purge_at) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='RETAINED_READ_DENIED'; END IF;
 PERFORM @a@.deletion_write_v1('RetentionReadAudit',NULL,jsonb_build_object('id',id,'subject_id',subject,'opaque_evidence_id',evidence,'request_id',request,'reader',session_user,'read_at',clock_timestamp(),'transaction_id',pg_current_xact_id()::text));
 DELETE FROM @g@.deletion_context WHERE xid=pg_current_xact_id();RETURN id;
END $fn$;
-- Closed standalone extended-query statement, not a composable SQL expression.
-- current_query() is server-owned top-level query text, not a caller GUC. Exact
-- byte equality admits only this one parameterized SELECT: no DECLARE, CTE,
-- aggregate, CTAS, EXECUTE, DO, wrapper or multi-statement materialization.
-- Do not relax this into substring/regex/query-comment matching. SQL is NOT a
-- key authority: only ciphertext/key references leave SQL. Under the approved
-- g02-key-access-r1 boundary, pre-authorized buffered ciphertext can arrive late;
-- every NEW read still rechecks current time. A key_ref is not a key/permit.
CREATE FUNCTION @a@.retention_read_v1(subject uuid,evidence uuid,request uuid) RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE d @a@."DeletionRecord"; e @a@."RetainedEvidence"; result jsonb;
BEGIN
 IF pg_catalog.current_query() IS DISTINCT FROM 'SELECT retention_read_v1($1::uuid,$2::uuid,$3::uuid) result'
 THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='RETAINED_READ_DENIED'; END IF;
 PERFORM @a@.retention_enter_v1(subject,'RETENTION_READ');
 IF NOT EXISTS(SELECT 1 FROM @a@."RetentionReadAudit" WHERE subject_id=subject AND opaque_evidence_id=evidence AND request_id=request AND reader=session_user AND transaction_id<>pg_current_xact_id()) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='COMMITTED_READ_AUDIT_REQUIRED'; END IF;
 SELECT * INTO d FROM @a@."DeletionRecord" WHERE subject_id=subject FOR SHARE;
 SELECT * INTO e FROM @a@."RetainedEvidence" WHERE subject_id=subject AND opaque_evidence_id=evidence;
 IF d.phase IS DISTINCT FROM 'DELETED_COMPLETE' OR e.subject_id IS NULL OR NOT (clock_timestamp()<d.purge_at AND clock_timestamp()<e.purge_at)
 THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='RETAINED_READ_DENIED'; END IF;
 result:=jsonb_build_object('subject_id',subject,'opaque_evidence_id',evidence,'key_ref',e.key_ref,'ciphertext',encode(e.encrypted_payload,'hex'),'purge_at',to_char(e.purge_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'));
 -- Recheck after lock waits and audit work, including equality at either cutoff.
 IF NOT @a@.retention_cutoff_v1(d.purge_at,e.purge_at) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='RETAINED_READ_DENIED'; END IF;
 DELETE FROM @g@.deletion_context WHERE xid=pg_current_xact_id();RETURN result;
END $fn$;
CREATE FUNCTION @a@.retention_claim_journal_v1(lim integer) RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE v @a@."FinalizationJournalEvent"; row jsonb; result jsonb:='[]';
BEGIN
 PERFORM @a@.retention_enter_v1(gen_random_uuid(),'RETENTION_JOURNAL');
 IF lim IS NULL OR lim NOT BETWEEN 1 AND 100 THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='INVALID_BATCH_LIMIT'; END IF;
 FOR v IN SELECT e.* FROM @a@."FinalizationJournalEvent" e JOIN @a@."DeletionRecord" d USING(subject_id)
  WHERE e.status='PENDING' AND coalesce(e.next_attempt,'-infinity')<=clock_timestamp() AND coalesce(e.lease_until,'-infinity')<=clock_timestamp()
  AND d.finalization_event_id=e.event_id AND (d.effective_deleted_at,d.purge_at)=(e.effective_deleted_at,e.purge_at) AND d.phase IN ('DELETED_COMPLETE','PURGED')
  ORDER BY e.next_attempt NULLS FIRST,e.event_id LIMIT lim FOR UPDATE OF e SKIP LOCKED LOOP
  row:=to_jsonb(v)||CASE WHEN v.attempts>=5 THEN jsonb_build_object('status','QUARANTINED','last_error','INVARIANT_FAILURE') ELSE jsonb_build_object('run_id',gen_random_uuid(),'fence',v.fence+1,'attempts',v.attempts+1,'lease_until',clock_timestamp()+interval '60 seconds') END;
  PERFORM @a@.deletion_write_v1('FinalizationJournalEvent',to_jsonb(v),row);
  IF v.attempts<5 THEN result:=result||jsonb_build_array(row||jsonb_build_object('fence',row->>'fence','effective_deleted_at',to_char(v.effective_deleted_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),'purge_at',to_char(v.purge_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'))); END IF;
 END LOOP;
 DELETE FROM @g@.deletion_context WHERE xid=pg_current_xact_id();RETURN result;
END $fn$;
CREATE FUNCTION @a@.retention_journal_v1(event uuid) RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE v @a@."FinalizationJournalEvent";
BEGIN
 PERFORM @a@.retention_enter_v1(gen_random_uuid(),'RETENTION_JOURNAL');
 SELECT * INTO v FROM @a@."FinalizationJournalEvent" WHERE event_id=event;
 DELETE FROM @g@.deletion_context WHERE xid=pg_current_xact_id();
 IF v.event_id IS NULL THEN RETURN NULL; END IF;
 RETURN to_jsonb(v)||jsonb_build_object('fence',v.fence::text,'effective_deleted_at',to_char(v.effective_deleted_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),'purge_at',to_char(v.purge_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'));
END $fn$;
CREATE FUNCTION @a@.retention_ack_journal_v1(event uuid,run uuid,f bigint,effective timestamptz,deadline timestamptz,success boolean,code text) RETURNS void LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE v @a@."FinalizationJournalEvent"; row jsonb;
BEGIN
 PERFORM @a@.retention_enter_v1(gen_random_uuid(),'RETENTION_JOURNAL');
 IF success IS NULL OR (NOT success AND (code IS NULL OR code NOT IN ('TRANSIENT','UNAVAILABLE','INVARIANT_FAILURE'))) THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='INVALID_FAILURE_CODE'; END IF;
 SELECT * INTO v FROM @a@."FinalizationJournalEvent" WHERE event_id=event FOR UPDATE;
 IF v.event_id IS NULL OR (v.effective_deleted_at,v.purge_at) IS DISTINCT FROM (effective,deadline) THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='JOURNAL_EVENT_CONFLICT'; END IF;
 -- Lost acknowledgement can be retried only with the identical delivery fence.
 IF v.run_id IS DISTINCT FROM run OR v.fence IS DISTINCT FROM f OR (v.status<>'DELIVERED' AND (v.status<>'PENDING' OR v.lease_until IS NULL OR v.lease_until<=clock_timestamp()))
 THEN RAISE EXCEPTION USING ERRCODE='40001',MESSAGE='STALE_JOURNAL_FENCE'; END IF;
 IF v.status='DELIVERED' AND success THEN DELETE FROM @g@.deletion_context WHERE xid=pg_current_xact_id();RETURN; END IF;
 IF v.status='DELIVERED' THEN RAISE EXCEPTION USING ERRCODE='40001',MESSAGE='STALE_JOURNAL_FENCE'; END IF;
 row:=to_jsonb(v)||jsonb_build_object('status',CASE WHEN success THEN 'DELIVERED' WHEN code='INVARIANT_FAILURE' OR v.attempts>=5 THEN 'QUARANTINED' ELSE 'PENDING' END,'lease_until',NULL,'last_error',CASE WHEN success THEN NULL ELSE code END,'next_attempt',clock_timestamp()+make_interval(secs=>least(3600,30*power(2,v.attempts)*(0.5+random()))));
 PERFORM @a@.deletion_write_v1('FinalizationJournalEvent',to_jsonb(v),row);
 DELETE FROM @g@.deletion_context WHERE xid=pg_current_xact_id();
END $fn$;
CREATE FUNCTION @a@.retention_register_inventory_v1(id uuid,kind text,ref text,subject uuid,created timestamptz,expiry timestamptz) RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE v @a@."RetentionInventory"; seal jsonb; row jsonb;
BEGIN
 PERFORM @a@.retention_enter_v1(subject,'RETENTION_INVENTORY');
 PERFORM 1 FROM @a@."DeletionRecord" WHERE subject_id=subject FOR UPDATE;
 IF NOT FOUND OR id IS NULL OR kind IS NULL OR ref IS NULL OR created IS NULL OR expiry IS NULL OR created>clock_timestamp() THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='INVALID_INVENTORY'; END IF;
 SELECT * INTO v FROM @a@."RetentionInventory" i WHERE i.id=retention_register_inventory_v1.id OR (i.kind=retention_register_inventory_v1.kind AND i.opaque_ref=ref) FOR UPDATE;
 IF FOUND THEN
  IF (v.id,v.kind,v.opaque_ref,v.subject_id,v.created_at,v.expires_at) IS DISTINCT FROM (id,kind,ref,subject,created,expiry) THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='INVENTORY_IDENTITY_CONFLICT'; END IF;
 ELSE
  IF (SELECT count(*) FROM @a@."RetentionInventory" WHERE subject_id=subject)>=100 THEN RAISE EXCEPTION USING ERRCODE='54000',MESSAGE='INVENTORY_BATCH_CAPACITY'; END IF;
  row:=jsonb_build_object('id',id,'kind',kind,'opaque_ref',ref,'subject_id',subject,'created_at',created,'expires_at',expiry,'observed_deleted_at',NULL,'status','UNKNOWN','attempts',0,'next_attempt',NULL,'fence',0);
  PERFORM @a@.deletion_write_v1('RetentionInventory',NULL,row);
  SELECT to_jsonb(s) INTO seal FROM @a@."RetentionInventorySeal" s WHERE subject_id=subject;
  IF seal IS NOT NULL THEN PERFORM @a@.deletion_write_v1('RetentionInventorySeal',seal,NULL); END IF;
  SELECT * INTO v FROM @a@."RetentionInventory" i WHERE i.id=retention_register_inventory_v1.id;
 END IF;
 DELETE FROM @g@.deletion_context WHERE xid=pg_current_xact_id();RETURN to_jsonb(v)||jsonb_build_object('fence',v.fence::text);
END $fn$;
-- This records the registered verifier's observation, NOT external proof. A
-- failed/unavailable adapter must not call success. Changes invalidate the seal;
-- terminal journal retirement atomically revalidates the same complete inventory.
CREATE FUNCTION @a@.retention_observe_inventory_v1(id uuid,f bigint,deleted boolean) RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE v @a@."RetentionInventory"; row jsonb; seal jsonb; subject uuid;
BEGIN
 SELECT subject_id INTO subject FROM @a@."RetentionInventory" i WHERE i.id=retention_observe_inventory_v1.id;
 PERFORM @a@.retention_enter_v1(subject,'RETENTION_INVENTORY');
 PERFORM 1 FROM @a@."DeletionRecord" WHERE subject_id=subject FOR UPDATE;
 SELECT * INTO v FROM @a@."RetentionInventory" i WHERE i.id=retention_observe_inventory_v1.id FOR UPDATE;
 IF v.id IS NULL OR v.fence IS DISTINCT FROM f OR deleted IS NULL OR v.status='DELETED' THEN RAISE EXCEPTION USING ERRCODE='40001',MESSAGE='STALE_INVENTORY_FENCE'; END IF;
 IF v.kind='JOURNAL' AND deleted AND (clock_timestamp()<v.expires_at OR NOT EXISTS(SELECT 1 FROM @a@."RetentionInventorySeal" WHERE subject_id=subject) OR EXISTS(SELECT 1 FROM @a@."RetentionInventory" i JOIN @a@."DeletionRecord" d USING(subject_id) WHERE i.subject_id=subject AND i.kind IN ('BACKUP','OBJECT_VERSION') AND i.created_at<d.purge_at AND (i.status<>'DELETED' OR i.observed_deleted_at IS NULL)))
 THEN RAISE EXCEPTION USING ERRCODE='55000',MESSAGE='JOURNAL_RETIREMENT_BLOCKED'; END IF;
 row:=to_jsonb(v)||jsonb_build_object('status',CASE WHEN deleted THEN 'DELETED' ELSE 'PRESENT' END,'observed_deleted_at',CASE WHEN deleted THEN clock_timestamp() ELSE NULL END,'fence',v.fence+1);
 PERFORM @a@.deletion_write_v1('RetentionInventory',to_jsonb(v),row);
 SELECT to_jsonb(s) INTO seal FROM @a@."RetentionInventorySeal" s WHERE subject_id=subject;
 IF seal IS NOT NULL THEN PERFORM @a@.deletion_write_v1('RetentionInventorySeal',seal,NULL); END IF;
 DELETE FROM @g@.deletion_context WHERE xid=pg_current_xact_id();
 -- The subject lock still serializes registration and observations. A terminal
 -- journal transition is monotone and started with a verified complete seal;
 -- reuse the full reconciliation gate rather than carrying a stale digest or
 -- stranding the next journal after this transaction commits. Any failure rolls
 -- back both the observation and seal. Other observations still invalidate it.
 IF v.kind='JOURNAL' AND deleted THEN
  PERFORM @a@.retention_reconcile_inventory_v1(subject,ARRAY(SELECT i.id FROM @a@."RetentionInventory" i WHERE i.subject_id=subject ORDER BY i.id));
 END IF;
 RETURN row||jsonb_build_object('fence',row->>'fence');
END $fn$;
CREATE FUNCTION @a@.retention_reconcile_inventory_v1(subject uuid,ids uuid[]) RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE actual uuid[]; seal jsonb; row jsonb;
BEGIN
 PERFORM @a@.retention_enter_v1(subject,'RETENTION_INVENTORY');
 PERFORM 1 FROM @a@."DeletionRecord" WHERE subject_id=subject FOR UPDATE;
 SELECT coalesce(array_agg(id ORDER BY id),'{}') INTO actual FROM @a@."RetentionInventory" WHERE subject_id=subject;
 IF ids IS NULL OR cardinality(ids)>100 OR actual IS DISTINCT FROM ARRAY(SELECT x FROM unnest(ids)x ORDER BY x)
  OR EXISTS(SELECT 1 FROM @a@."RetentionInventory" WHERE subject_id=subject AND (status NOT IN ('PRESENT','DELETED') OR (status='PRESENT' AND kind<>'JOURNAL' AND expires_at<=clock_timestamp()) OR (status='DELETED' AND observed_deleted_at IS NULL)))
 THEN RAISE EXCEPTION USING ERRCODE='55000',MESSAGE='INVENTORY_UNVERIFIED'; END IF;
 SELECT to_jsonb(s) INTO seal FROM @a@."RetentionInventorySeal" s WHERE subject_id=subject;
 row:=jsonb_build_object('subject_id',subject,'manifest_digest',encode(sha256(convert_to(coalesce((SELECT jsonb_agg(to_jsonb(i) ORDER BY id)::text FROM @a@."RetentionInventory" i WHERE subject_id=subject),'[]'),'UTF8')),'hex'),'verified_at',clock_timestamp(),'item_count',cardinality(actual));
 PERFORM @a@.deletion_write_v1('RetentionInventorySeal',seal,row);
 DELETE FROM @g@.deletion_context WHERE xid=pg_current_xact_id();RETURN row||jsonb_build_object('verified',true);
END $fn$;
REVOKE ALL ON FUNCTION @a@.retention_cutoff_v1(timestamptz,timestamptz),@a@.retention_enter_v1(uuid,text),@a@.retention_audit_v1(uuid,uuid,uuid),@a@.retention_read_v1(uuid,uuid,uuid),@a@.retention_claim_journal_v1(integer),@a@.retention_journal_v1(uuid),@a@.retention_ack_journal_v1(uuid,uuid,bigint,timestamptz,timestamptz,boolean,text),@a@.retention_register_inventory_v1(uuid,text,text,uuid,timestamptz,timestamptz),@a@.retention_observe_inventory_v1(uuid,bigint,boolean),@a@.retention_reconcile_inventory_v1(uuid,uuid[]) FROM PUBLIC;
$ddl$,'@a@',a),'@g@',g),'@j@',j);
END $install$;
DO $install$
DECLARE a text:=quote_ident(current_schema()); g text:=quote_ident(current_schema()||'_guard'); j text:=quote_ident(current_schema()||'_jobs');
BEGIN
EXECUTE replace(replace(replace($ddl$
-- Called only by the sealed restore verifier after authenticating the current
-- external journal. The database ledger alone is never restore authority.
CREATE FUNCTION @a@.restore_suppress_v1(subject uuid,event uuid,effective timestamptz,deadline timestamptz,lim integer) RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE s @a@."RestoreSuppression"; d @a@."DeletionRecord"; row jsonb; t text; pending boolean;
BEGIN
 PERFORM @a@.retention_enter_v1(subject,'RESTORE_SUPPRESSION');
 IF lim IS NULL OR lim NOT BETWEEN 1 AND 100 OR event IS NULL OR effective IS NULL OR deadline IS NULL OR effective>clock_timestamp()
  OR deadline IS DISTINCT FROM (((effective AT TIME ZONE 'UTC')+interval '6 months') AT TIME ZONE 'UTC') THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='RESTORE_EVENT_CONFLICT'; END IF;
 PERFORM 1 FROM @a@."User" WHERE id=subject FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='FORBIDDEN'; END IF;
 SELECT * INTO s FROM @a@."RestoreSuppression" WHERE subject_id=subject FOR UPDATE;
 SELECT * INTO d FROM @a@."DeletionRecord" WHERE subject_id=subject FOR UPDATE;
 IF (s.subject_id IS NOT NULL AND (s.event_id,s.effective_deleted_at,s.purge_at) IS DISTINCT FROM (event,effective,deadline))
  OR (d.effective_deleted_at IS NOT NULL AND (d.finalization_event_id,d.effective_deleted_at,d.purge_at) IS DISTINCT FROM (event,effective,deadline))
 THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='RESTORE_EVENT_CONFLICT'; END IF;
 IF s.subject_id IS NULL THEN
  PERFORM @a@.deletion_write_v1('RestoreSuppression',NULL,jsonb_build_object('subject_id',subject,'event_id',event,'effective_deleted_at',effective,'purge_at',deadline,'status','SCRUBBING'));
 END IF;
 SELECT to_jsonb(u) INTO row FROM @a@."User" u WHERE id=subject;
 IF row->>'email_norm' IS NOT NULL OR row->>'password_hash' IS NOT NULL OR row->>'google_sub' IS NOT NULL OR row->>'auth_provider' IS NOT NULL OR row->>'disabled_at' IS NULL OR (row->>'operator')::boolean THEN
  PERFORM @a@.deletion_write_v1('User',row,row||jsonb_build_object('disabled_at',coalesce((row->>'disabled_at')::timestamptz,clock_timestamp()),'email_norm',NULL,'password_hash',NULL,'google_sub',NULL,'auth_provider',NULL,'operator',false));
 END IF;
 -- Revocation is immediate through disabled User even if a bounded batch leaves
 -- sessions. Repeated imports drain credentials before compaction can start.
 FOREACH t IN ARRAY ARRAY['Session','AuthToken','UserProfile','ShareSetting','PreferredGame'] LOOP
  FOR row IN EXECUTE format('SELECT to_jsonb(v) FROM @a@.%I v WHERE user_id=$1 ORDER BY to_jsonb(v)::text LIMIT $2',t) USING subject,lim LOOP PERFORM @a@.deletion_write_v1(t,row,NULL); END LOOP;
 END LOOP;
 pending:=EXISTS(SELECT 1 FROM @a@."Session" WHERE user_id=subject) OR EXISTS(SELECT 1 FROM @a@."AuthToken" WHERE user_id=subject);
 IF d.subject_id IS NULL AND NOT pending THEN
  row:=jsonb_build_object('subject_id',subject,'effective_deleted_at',NULL,'purge_at',NULL,'phase','REQUESTED','cursor',NULL,'attempts',0,'fence',0,'run_id',NULL,'lease_until',NULL,'checkpoint_version',0,'reconciliation_digest',NULL,'finalization_event_id',NULL,'failure_status',NULL,'last_error',NULL,'next_attempt',NULL);
  PERFORM @a@.deletion_write_v1('DeletionRecord',NULL,row);
 END IF;
 -- Capability is registered only for the explicitly imported subject; normal
 -- DeletionStep command/lease/phase/pending checks still apply to all batches.
 INSERT INTO @j@.subject_capability(login,subject_id) VALUES(session_user,subject) ON CONFLICT DO NOTHING;
 DELETE FROM @g@.deletion_context WHERE xid=pg_current_xact_id();
 RETURN jsonb_build_object('subject_id',subject,'scrubbed',NOT pending,'sealed',true);
END $fn$;
CREATE FUNCTION @a@.restore_finish_v1(subject uuid,run uuid,f bigint,version bigint) RETURNS void LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE s @a@."RestoreSuppression"; candidate jsonb; d @a@."DeletionRecord";
BEGIN
 -- Independently require restore privilege, then reuse ordinary lifecycle
 -- entry, reconciliation and finalization instead of parallel compaction SQL.
 PERFORM @a@.retention_enter_v1(subject,'RESTORE_SUPPRESSION');
 PERFORM 1 FROM @a@."User" WHERE id=subject FOR UPDATE;
 SELECT * INTO s FROM @a@."RestoreSuppression" WHERE subject_id=subject FOR UPDATE;
 SELECT * INTO d FROM @a@."DeletionRecord" WHERE subject_id=subject FOR UPDATE;
 IF s.subject_id IS NULL THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='RESTORE_SUPPRESSION_REQUIRED'; END IF;
 IF d.phase IN ('DELETED_COMPLETE','PURGED') AND (d.finalization_event_id,d.effective_deleted_at,d.purge_at)=(s.event_id,s.effective_deleted_at,s.purge_at) THEN
  IF (d.run_id,d.fence,d.checkpoint_version) IS DISTINCT FROM (run,f,version) THEN RAISE EXCEPTION USING ERRCODE='40001',MESSAGE='STALE_DELETION_CHECKPOINT'; END IF;
  -- A post-compaction backup needs no new projection or finalization, but must
  -- still reconcile before marking imported suppression applied, even on retry.
  PERFORM @a@.deletion_inventory_v1(subject);
  IF EXISTS(SELECT 1 FROM @a@."DeletionEnvelope" WHERE subject_id=subject)
   OR (d.phase='PURGED' AND EXISTS(SELECT 1 FROM @a@."RetainedEvidence" WHERE subject_id=subject))
  THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='DELETION_RAW_REMAINS'; END IF;
  IF s.status<>'APPLIED' THEN PERFORM @a@.deletion_write_v1('RestoreSuppression',to_jsonb(s),to_jsonb(s)||jsonb_build_object('status','APPLIED')); END IF;
  DELETE FROM @g@.deletion_context WHERE xid=pg_current_xact_id();RETURN;
 END IF;
 DELETE FROM @g@.deletion_context WHERE xid=pg_current_xact_id();
 PERFORM @a@.deletion_enter_v1(subject,run,f,version,'RECONCILING',ARRAY[]::uuid[]);
 candidate:=@a@.deletion_inventory_v1(subject)||jsonb_build_object('subject_id',subject,'event_id',s.event_id,'effective_deleted_at',s.effective_deleted_at,'purge_at',s.purge_at);
 UPDATE @g@.deletion_context SET proposal=candidate WHERE xid=pg_current_xact_id();
 PERFORM @a@.deletion_finalize_v1(subject,s.event_id);
 PERFORM @a@.retention_enter_v1(subject,'RESTORE_SUPPRESSION');
 PERFORM @a@.deletion_write_v1('RestoreSuppression',to_jsonb(s),to_jsonb(s)||jsonb_build_object('status','APPLIED'));
 DELETE FROM @g@.deletion_context WHERE xid=pg_current_xact_id();
END $fn$;
CREATE FUNCTION @a@.retention_purge_v1(subject uuid,run uuid,f bigint,version bigint,lim integer) RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE d @a@."DeletionRecord"; row jsonb; n integer:=0; done boolean;
BEGIN
 PERFORM @a@.retention_enter_v1(subject,'RETENTION_PURGE');
 IF lim IS NULL OR lim NOT BETWEEN 1 AND 100 THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='INVALID_BATCH_LIMIT'; END IF;
 PERFORM 1 FROM @a@."User" WHERE id=subject FOR UPDATE;
 SELECT * INTO d FROM @a@."DeletionRecord" WHERE subject_id=subject FOR UPDATE;
 IF d.subject_id IS NULL OR d.run_id IS DISTINCT FROM run OR d.fence IS DISTINCT FROM f OR d.checkpoint_version IS DISTINCT FROM version THEN RAISE EXCEPTION USING ERRCODE='40001',MESSAGE='STALE_DELETION_CHECKPOINT'; END IF;
 IF d.phase NOT IN ('DELETED_COMPLETE','PURGED') OR d.purge_at>clock_timestamp() OR d.purge_at IS NULL THEN RAISE EXCEPTION USING ERRCODE='55000',MESSAGE='PURGE_NOT_DUE'; END IF;
 FOR row IN SELECT to_jsonb(e) FROM @a@."RetainedEvidence" e WHERE subject_id=subject AND purge_at<=clock_timestamp() ORDER BY evidence_kind,opaque_evidence_id LIMIT lim LOOP
  PERFORM @a@.deletion_write_v1('RetainedEvidence',row,NULL);
  IF NOT EXISTS(SELECT 1 FROM @a@."PhysicalCleanupQueue" WHERE kind='CIPHERTEXT' AND opaque_ref=row->>'opaque_evidence_id') THEN
   PERFORM @a@.deletion_write_v1('PhysicalCleanupQueue',NULL,jsonb_build_object('id',gen_random_uuid(),'kind','CIPHERTEXT','opaque_ref',row->>'opaque_evidence_id','cutoff',d.purge_at,'state','PENDING','next_attempt',clock_timestamp(),'run_id',NULL,'lease_until',NULL,'fence',0,'attempts',0,'last_error',NULL));
  END IF;
  n:=n+1;
 END LOOP;
 done:=NOT EXISTS(SELECT 1 FROM @a@."RetainedEvidence" WHERE subject_id=subject) AND NOT EXISTS(SELECT 1 FROM @a@."DeletionEnvelope" WHERE subject_id=subject);
 IF d.phase<>'PURGED' OR n>0 THEN PERFORM @a@.deletion_write_v1('DeletionRecord',to_jsonb(d),to_jsonb(d)||jsonb_build_object('phase',CASE WHEN done THEN 'PURGED' ELSE d.phase END,'checkpoint_version',d.checkpoint_version+1)); END IF;
 DELETE FROM @g@.deletion_context WHERE xid=pg_current_xact_id();RETURN jsonb_build_object('removed',n,'done',done);
END $fn$;
CREATE FUNCTION @a@.retention_abandon_staging_v1(subject uuid,run uuid,f bigint,version bigint,lim integer) RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE d @a@."DeletionRecord"; row jsonb; n integer:=0;
BEGIN
 PERFORM @a@.retention_enter_v1(subject,'RETENTION_PURGE');
 IF lim IS NULL OR lim NOT BETWEEN 1 AND 100 THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='INVALID_BATCH_LIMIT'; END IF;
 PERFORM 1 FROM @a@."User" WHERE id=subject FOR UPDATE;
 SELECT * INTO d FROM @a@."DeletionRecord" WHERE subject_id=subject FOR UPDATE;
 IF d.subject_id IS NULL OR d.run_id IS DISTINCT FROM run OR d.fence IS DISTINCT FROM f OR d.checkpoint_version IS DISTINCT FROM version THEN RAISE EXCEPTION USING ERRCODE='40001',MESSAGE='STALE_DELETION_CHECKPOINT'; END IF;
 IF d.failure_status IS NULL OR coalesce(d.lease_until,'-infinity')>clock_timestamp() OR d.effective_deleted_at IS NOT NULL THEN RAISE EXCEPTION USING ERRCODE='55000',MESSAGE='STAGING_NOT_ABANDONED'; END IF;
 FOR row IN SELECT to_jsonb(e) FROM @a@."DeletionEnvelope" e WHERE subject_id=subject AND created_at<=clock_timestamp()-interval '1 hour' ORDER BY phase,opaque_evidence_id LIMIT lim LOOP
  PERFORM @a@.deletion_write_v1('DeletionEnvelope',row,NULL);n:=n+1;
  PERFORM @a@.deletion_write_v1('PhysicalCleanupQueue',NULL,jsonb_build_object('id',gen_random_uuid(),'kind','CIPHERTEXT','opaque_ref',row->>'opaque_evidence_id','cutoff',clock_timestamp(),'state','PENDING','next_attempt',clock_timestamp(),'run_id',NULL,'lease_until',NULL,'fence',0,'attempts',0,'last_error',NULL));
 END LOOP;
 IF n>0 THEN PERFORM @a@.deletion_write_v1('DeletionRecord',to_jsonb(d),to_jsonb(d)||jsonb_build_object('checkpoint_version',d.checkpoint_version+1)); END IF;
 DELETE FROM @g@.deletion_context WHERE xid=pg_current_xact_id();RETURN jsonb_build_object('removed',n,'quarantined',true);
END $fn$;
REVOKE ALL ON FUNCTION @a@.restore_suppress_v1(uuid,uuid,timestamptz,timestamptz,integer),@a@.restore_finish_v1(uuid,uuid,bigint,bigint),@a@.retention_purge_v1(uuid,uuid,bigint,bigint,integer),@a@.retention_abandon_staging_v1(uuid,uuid,bigint,bigint,integer) FROM PUBLIC;
$ddl$,'@a@',a),'@g@',g),'@j@',j);
END $install$;
DO $install$
DECLARE a text:=quote_ident(current_schema()); g text:=quote_ident(current_schema()||'_guard');
BEGIN
EXECUTE replace(replace($ddl$
CREATE FUNCTION @a@.retention_inventory_state_v1(subject uuid) RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE items jsonb; verified boolean;
BEGIN
 PERFORM @a@.retention_enter_v1(subject,'RETENTION_INVENTORY');
 PERFORM 1 FROM @a@."DeletionRecord" WHERE subject_id=subject FOR SHARE;
 SELECT coalesce(jsonb_agg(to_jsonb(i)||jsonb_build_object('fence',i.fence::text) ORDER BY id),'[]') INTO items FROM @a@."RetentionInventory" i WHERE subject_id=subject;
 verified:=EXISTS(SELECT 1 FROM @a@."RetentionInventorySeal" WHERE subject_id=subject)
  AND NOT EXISTS(SELECT 1 FROM @a@."RetentionInventory" WHERE subject_id=subject AND (status NOT IN ('PRESENT','DELETED') OR (status='PRESENT' AND kind<>'JOURNAL' AND expires_at<=clock_timestamp())));
 DELETE FROM @g@.deletion_context WHERE xid=pg_current_xact_id();RETURN jsonb_build_object('items',items,'verified',verified);
END $fn$;
CREATE FUNCTION @a@.retention_due_v1(lim integer) RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE result jsonb;
BEGIN
 PERFORM @a@.retention_enter_v1(gen_random_uuid(),'RETENTION_PURGE');
 IF lim IS NULL OR lim NOT BETWEEN 1 AND 100 THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='INVALID_BATCH_LIMIT'; END IF;
 SELECT coalesce(jsonb_agg(v),'[]') INTO result FROM (SELECT d.subject_id,d.run_id,d.fence::text,d.checkpoint_version::text,d.phase,d.failure_status
  FROM @a@."DeletionRecord" d WHERE (d.phase='DELETED_COMPLETE' AND d.purge_at<=clock_timestamp()) OR
   (d.failure_status IS NOT NULL AND coalesce(d.lease_until,'-infinity')<=clock_timestamp() AND EXISTS(SELECT 1 FROM @a@."DeletionEnvelope" e WHERE e.subject_id=d.subject_id AND e.created_at<=clock_timestamp()-interval '1 hour'))
  ORDER BY d.purge_at NULLS LAST,d.subject_id LIMIT lim) v;
 DELETE FROM @g@.deletion_context WHERE xid=pg_current_xact_id();RETURN result;
END $fn$;
REVOKE ALL ON FUNCTION @a@.retention_inventory_state_v1(uuid),@a@.retention_due_v1(integer) FROM PUBLIC;
$ddl$,'@a@',a),'@g@',g);
END $install$;
COMMIT;
