import type pg from "pg";
import { createHash } from "node:crypto";
import protectedObjects from "./protected-objects.json";
import deletionObjects from "./protected-objects-025.json";
import retirementObjects from "./protected-objects-028.json";
import providerObjects from "./protected-objects-030.json";
import { assertFunctionBodies } from './function-body-contract';
import { deletionPredicate } from './deletion-contract';

const q = (name: string) => `"${name.replaceAll('"', '""')}"`;
export const entrySignatures = [
  "ingest_page_v1(uuid,uuid,bigint,jsonb)", "ingest_tcgcsv_page_v1(uuid,uuid,bigint,jsonb)", "record_ingestion_failure_v1(uuid,uuid,bigint,text,text)", "seal_ingestion_v1(uuid)",
  "enter_inventory_v1(text,uuid,uuid,uuid,uuid,text,text,uuid)", "plan_inventory_v1(jsonb)",
  "enter_cancel_v1(text,uuid,uuid,uuid,uuid,uuid,uuid,text,text,uuid)", "enter_adjust_v1(text,uuid,uuid,uuid,uuid,uuid,uuid,text,text,uuid)",
  "enter_financial_v1(text,uuid,uuid,uuid,uuid,uuid,text,text,uuid)", "plan_adjust_v1(jsonb)",
  "enter_auth_v1(text,uuid,uuid,uuid,uuid,text,text,uuid)",
  "enter_complete_v1(text,uuid,uuid,uuid,uuid,uuid,uuid,text,text,uuid)",
  "enter_deal_v1(text,uuid,uuid,uuid,uuid,uuid,uuid,uuid,uuid,text,text,uuid)",
  "enter_cost_v1(text,uuid,uuid,uuid,uuid,uuid,text,text,uuid)",
  "enter_cleanup_v1(text,uuid,uuid,uuid,uuid,uuid,text,text,uuid)",
  "enter_worker_v1(text,text,uuid,uuid,bigint,uuid,uuid,uuid,uuid,text,text,uuid)",
  "enter_registration_v1(text,uuid,text,text,text,text,uuid,uuid,text,text,uuid)",
  "prepare_registration_v1()", "seal_registration_v1(uuid)",
  "enter_user_v1(text,uuid,uuid,uuid,text,text,uuid)", "prepare_user_v1()", "seal_user_v1(uuid)",
  "enter_subject_init_v1(text,uuid,text,text,uuid)",
  "enter_subject_effect_v1(text,uuid,uuid,bigint,text,text,uuid)",
  "prepare_subject_v1()", "seal_subject_v1(uuid)", "finish_subject_recovery_v1(uuid)",
  "prepare_write_v1()", "seal_write_v1(uuid)", "finish_recovery_v1(uuid)",
  "enter_message_v1(text,uuid,uuid,uuid,uuid,text,text,uuid)",
  "enter_trust_v1(text,uuid,uuid,uuid,text,text,uuid)",
  "enter_report_v1(text,uuid,uuid,text,text,uuid)",
  "enter_moderation_v1(text,uuid,uuid,uuid,text,text,uuid)",
] as const;
export const guardHelperSignatures=["ingestion_insert_v1(text,jsonb)","enter_ingestion_v1(text,uuid,uuid,bigint,text,jsonb)","prepare_ingestion_v1()","enter_owner_v1(text,uuid,uuid,uuid,uuid,text,text,uuid)","enter_complete_domain_v1(text,uuid,uuid,uuid,uuid,uuid,uuid,text,text,uuid)","seal_domain_v1(uuid)","finish_domain_recovery_v1(uuid)","lock_identity_keys_v1(text,text,text,text,uuid)","enter_subject_domain_v1(text,uuid,uuid,bigint,text,text,uuid,boolean)","prepare_stock_domain_v1()","seal_deal_v1(uuid)","prepare_deal_domain_v1()","seal_cost_v1(uuid)","seal_cleanup_v1(uuid)","seal_inventory_v1(uuid)","seal_cancel_v1(uuid)","seal_adjust_v1(uuid)","seal_financial_v1(uuid)","prepare_deal_domain_v2()","prepare_social_v1()","seal_message_v1(uuid)","seal_trust_v1(uuid)","seal_report_v1(uuid)","seal_moderation_v1(uuid)"] as const;
export const guardColumns = {
  ProviderApproval: ["game_code","source","enabled","approved_at"],
  User: ["id", "disabled_at", "email_norm", "google_sub", "operator"], Session: ["id", "user_id", "revoked_at", "expires_at"],
  AuthToken: ["id","user_id","kind","consumed_at","expires_at"],
  UserProfile: ["user_id","contacts","contact_visibility"], ShareSetting: ["user_id","profile_public","inventory_public"], PreferredGame: ["user_id","game_code"],
  MutationPrincipal: ["id", "kind", "user_id", "service_name"],
  MutationReceipt: ["id", "principal_id", "command", "client_key", "payload_hash", "resource_kind", "resource_id", "result_version", "outcome", "created_at"],
  StockVersion: ["user_id", "variant_id", "version"],
  Variant: ["id", "printing_id", "finish", "language"], Printing: ["id", "card_id", "set_code", "collector_number", "language", "release_date", "is_promo", "faces"], Card: ["id", "game_code", "name", "gameplay_fields"],
  SourceIdentity: ["game_code", "source", "source_id", "target_kind", "target_id"],
  PricePoint: ["id", "variant_id", "source", "currency", "quote_type", "source_scope", "value_cents", "as_of", "ingested_at"],
  Quarantine: ["id", "game_code", "source", "source_id", "reason", "payload_ref", "mapping_version", "created_at"],
  KeepOverride: ["user_id", "variant_id", "keep"], VariantPolicy: ["user_id", "game_code", "keep_default"],
  Listing: ["id", "seller_id", "variant_id", "version", "quantity", "condition", "unit_price_cents", "status"],
  ListingPhoto: ["id", "listing_id", "object_key", "position", "label", "etag", "byte_size", "finalized_at", "upload_token_hash", "upload_token_expires_at", "upload_token_consumed_at", "upload_revoked_at"],
  Reservation: ["id", "seller_id", "buyer_id", "variant_id", "listing_id", "current_revision_id", "status", "version", "quantity", "condition", "agreed_unit_price_cents"],
  ReservationRevision: ["id", "quantity", "agreed_unit_price_cents", "revision_no", "reservation_id", "prior_revision_id", "effective_cost_total_cents", "recorded_quantity", "defaulted_quantity"],
  Lot: ["id", "user_id", "variant_id", "acquired_at", "fifo_tie_id", "source_tx_id", "quantity", "version", "condition", "cost_version", "unit_cost_cents", "cost_provenance"],
  ReservationAllocation: ["id", "reservation_id", "revision_id", "lot_id", "quantity", "seller_id", "variant_id", "condition", "ordinal", "lot_version_at_accept", "source_unit_cost_cents", "cost_provenance", "effective_unit_cost_cents", "defaulted", "lot_cost_version"],
  CostCorrection: ["id", "lot_id", "before_cents", "after_cents", "before_provenance", "after_provenance", "prior_cost_version", "reason", "actor_id", "created_at", "created_receipt_id"],
  FinancialCorrection: ["id", "ledger_entry_id", "created_receipt_id"],
  Transfer: ["id", "reservation_id", "created_receipt_id"],
  SaleAllocation: ["transfer_id"], LedgerEntry: ["id", "user_id", "variant_id", "transfer_id", "reservation_id"],
  WorkerJob: ["id","kind","source","run_id","cursor","lease_until","fence","status","retries","attempts","attempted_count","accepted_count","quarantine_count","retried_count","snapshot_version","mapping_version","code_version","last_error","started_at","completed_at"],
  DeletionRecord: ["subject_id","effective_deleted_at","purge_at","phase","cursor","attempts","fence","run_id","lease_until","checkpoint_version","reconciliation_digest","finalization_event_id","failure_status","last_error","next_attempt"],
  StockAdjustment: ["id", "user_id", "kind", "reason", "actor_id", "created_at", "created_receipt_id"], Outbox: ["id"],
  StockAdjustmentAllocation: ["adjustment_id", "lot_id", "variant_id", "condition", "quantity", "source_unit_cost_cents", "cost_provenance"],
  Conversation: ["id", "listing_id", "buyer_id", "seller_id"],
  Message: ["id", "conversation_id", "sender_id", "kind", "body"],
  ReadWatermark: ["user_id", "conversation_id", "last_read_message_id"],
  Review: ["id", "reservation_id", "reviewer_id", "rating"],
  Reference: ["id", "author_id", "subject_id"],
  Report: ["id", "reporter_id", "target_kind", "target_id", "reason", "status"],
  ModerationAction: ["id", "report_id", "operator_id"],
  PhysicalCleanupReplayAudit: ["request_id", "queue_id", "prior_fence", "replay_fence", "run_id", "actor", "reason", "replayed_at", "transaction_id"],
  PhysicalCleanupQueue: ["id", "kind", "opaque_ref", "cutoff", "state", "next_attempt", "run_id", "lease_until", "fence", "attempts", "last_error"],
  PhysicalCleanupObjectFinishEvidence: ["queue_id", "run_id", "fence", "finished_at", "verification_contract"],
  PhysicalCleanupPendingUploadBarrier: ["queue_id", "receipt_id", "not_before", "verification_contract"],
} as const;

const protectedTables = ["Game","Card","Printing","Variant","SourceIdentity","Quarantine","User","Session","AuthToken","UserProfile","ShareSetting","PreferredGame","MutationPrincipal","MutationReceipt","StockVersion","VariantPolicy","KeepOverride","Lot","PricePoint","Listing","ListingPhoto","Conversation","Message","ReadWatermark","Reservation","CostCorrection","ReservationRevision","ReservationAllocation","Transfer","SaleAllocation","LedgerEntry","FinancialCorrection","StockAdjustment","StockAdjustmentAllocation","Review","Reference","Report","ModerationAction","WorkerJob","Outbox","DeletionRecord","RetainedEvidence"] as const;

async function assertTriggerInventory(c: pg.Client, schema: string, priv: string) {
  const jobs=`${schema}_jobs`;
  const expected: {schema:string;table:string;name:string;fn:string;type:number;deferred:boolean}[] = [...protectedTables,...Object.keys(deletionObjects).filter(t=>!(t in protectedObjects)),...Object.keys(retirementObjects)].map((table) => ({ schema, table, name:"guard_admit", fn:table==='MutationPrincipal'?'principal_v2':table==='DeletionRecord'?'subject_admit_v1':['User','Session','AuthToken','UserProfile','ShareSetting','PreferredGame'].includes(table)?'auth_admit_v1':"admit_v1", type:31, deferred:false }));
  expected.push({ schema, table:"MutationReceipt", name:"guard_fresh_receipt", fn:"fresh_receipt_v1", type:5, deferred:false });
  for (const table of ["Card","Printing","Variant","PricePoint","Quarantine","Listing","ListingPhoto","StockVersion","StockAdjustment","Outbox","Reservation","ReservationRevision","ReservationAllocation","CostCorrection","Lot","Transfer","SaleAllocation","LedgerEntry","DeletionRecord","Conversation","Message","Review","Reference","Report","ModerationAction"]) expected.push({ schema, table: table as typeof protectedTables[number], name:"guard_effect", fn:"effect_v1", type:29, deferred:false });
  expected.push({ schema, table:"ReadWatermark", name:"guard_effect", fn:"read_watermark_effect_v1", type:29, deferred:false });
  const lifecycle = { schema:priv, table:"context", name:"guard_lifecycle", fn:"lifecycle_v1", type:21, deferred:true };
  const rows = (await c.query<{ schema:string; table:string; name:string; fn:string; type:number; deferred:boolean; safe:boolean }>(`SELECT n.nspname schema,r.relname "table",t.tgname name,p.proname fn,t.tgtype::int type,t.tgdeferrable deferred,
    t.tgenabled='O' AND NOT t.tgisinternal AND t.tgnargs=0 AND t.tgattr=''::int2vector AND t.tgqual IS NULL
    AND t.tginitdeferred=t.tgdeferrable AND pn.nspname=CASE WHEN r.relname='WorkerJob' OR n.nspname=$3 THEN $3 ELSE $2 END AND p.pronargs=0
    AND ((t.tgconstraint<>0)=t.tgdeferrable) safe
    FROM pg_trigger t JOIN pg_class r ON r.oid=t.tgrelid JOIN pg_namespace n ON n.oid=r.relnamespace
    JOIN pg_proc p ON p.oid=t.tgfoid JOIN pg_namespace pn ON pn.oid=p.pronamespace
    WHERE n.nspname IN ($1,$2,$3) AND (t.tgname LIKE 'guard_%' OR pn.nspname IN ($2,$3))`,[schema,priv,jobs])).rows;
  const inventory = [...expected,lifecycle,{schema:jobs,table:'context',name:'guard_job_lifecycle',fn:'lifecycle_v1',type:21,deferred:true}];
  if (rows.length!==inventory.length || rows.some((r)=>!r.safe || !inventory.some((e)=>e.schema===r.schema && e.table===r.table && e.name===r.name && e.fn===r.fn && e.type===r.type && e.deferred===r.deferred))) throw new Error("GUARD_TRIGGER_DRIFT");
}

async function assertPhotoSchemaReadiness(c: pg.Client, schema: string) {
  const constraints = (await c.query<{
    name: string; type: string; deferrable: boolean; deferred: boolean; validated: boolean;
    index_immediate: boolean | null; index_valid: boolean | null; index_ready: boolean | null;
    index_unique: boolean | null; access_method: string | null; columns: string[];
  }>(`SELECT con.conname name,con.contype::text type,con.condeferrable deferrable,
      con.condeferred deferred,con.convalidated validated,i.indimmediate index_immediate,
      i.indisvalid index_valid,i.indisready index_ready,i.indisunique index_unique,
      am.amname access_method,ARRAY(SELECT a.attname::text FROM unnest(con.conkey) WITH ORDINALITY k(attnum,ordinal)
        JOIN pg_attribute a ON a.attrelid=con.conrelid AND a.attnum=k.attnum ORDER BY k.ordinal) columns
    FROM pg_constraint con JOIN pg_class rel ON rel.oid=con.conrelid JOIN pg_namespace n ON n.oid=rel.relnamespace
    LEFT JOIN pg_index i ON i.indexrelid=con.conindid LEFT JOIN pg_class ir ON ir.oid=i.indexrelid
    LEFT JOIN pg_am am ON am.oid=ir.relam
    WHERE n.nspname=$1 AND rel.relname='ListingPhoto' AND con.conname='ListingPhoto_listing_id_position_key'`, [schema])).rows;
  const positionKey = constraints[0];
  if (constraints.length !== 1 || !positionKey || positionKey.type !== "u" || !positionKey.deferrable || positionKey.deferred
    || !positionKey.validated || positionKey.index_immediate !== false || !positionKey.index_valid || !positionKey.index_ready
    || !positionKey.index_unique || positionKey.access_method !== "btree"
    || JSON.stringify(positionKey.columns) !== JSON.stringify(["listing_id", "position"])) throw new Error("GUARD_PHOTO_SCHEMA_DRIFT");

  const uniqueIndexes = (await c.query<{
    name: string; immediate: boolean; key_columns: string[]; included_columns: string[];
    expression: boolean; predicate: boolean;
  }>(`SELECT ir.relname name,i.indimmediate immediate,
      ARRAY(SELECT a.attname::text FROM unnest(i.indkey::smallint[]) WITH ORDINALITY k(attnum,ordinal)
        JOIN pg_attribute a ON a.attrelid=i.indrelid AND a.attnum=k.attnum WHERE k.ordinal<=i.indnkeyatts ORDER BY k.ordinal) key_columns,
      ARRAY(SELECT a.attname::text FROM unnest(i.indkey::smallint[]) WITH ORDINALITY k(attnum,ordinal)
        JOIN pg_attribute a ON a.attrelid=i.indrelid AND a.attnum=k.attnum WHERE k.ordinal>i.indnkeyatts ORDER BY k.ordinal) included_columns,
      i.indexprs IS NOT NULL expression,i.indpred IS NOT NULL predicate
    FROM pg_index i JOIN pg_class rel ON rel.oid=i.indrelid JOIN pg_namespace n ON n.oid=rel.relnamespace
    JOIN pg_class ir ON ir.oid=i.indexrelid
    WHERE n.nspname=$1 AND rel.relname='ListingPhoto' AND i.indisunique AND i.indisvalid AND i.indisready
    ORDER BY ir.relname`, [schema])).rows;
  const positionIndexes = uniqueIndexes.filter((row) => row.key_columns.includes("listing_id") || row.key_columns.includes("position"));
  if (positionIndexes.length !== 1 || positionIndexes[0]!.name !== positionKey.name || positionIndexes[0]!.immediate
    || positionIndexes[0]!.expression || positionIndexes[0]!.predicate || positionIndexes[0]!.included_columns.length !== 0
    || JSON.stringify(positionIndexes[0]!.key_columns) !== JSON.stringify(["listing_id", "position"])
    || uniqueIndexes.some((row) => row.name !== positionKey.name && (row.expression || row.predicate))) {
    throw new Error("GUARD_PHOTO_SCHEMA_DRIFT");
  }

  const columns = (await c.query<{ name: string; type: string; not_null: boolean }>(`SELECT a.attname name,format_type(a.atttypid,a.atttypmod) type,a.attnotnull not_null
    FROM pg_attribute a JOIN pg_class rel ON rel.oid=a.attrelid JOIN pg_namespace n ON n.oid=rel.relnamespace
    WHERE n.nspname=$1 AND rel.relname='ListingPhoto' AND a.attname=ANY(ARRAY['listing_id','position','label']) AND a.attnum>0 AND NOT a.attisdropped ORDER BY a.attname`, [schema])).rows;
  if (JSON.stringify(columns) !== JSON.stringify([
    { name: "label", type: "text", not_null: true },
    { name: "listing_id", type: "uuid", not_null: true },
    { name: "position", type: "integer", not_null: true },
  ])) throw new Error("GUARD_PHOTO_SCHEMA_DRIFT");

  const checks = (await c.query<{ validated: boolean; deferrable: boolean; deferred: boolean; definition: string }>(`SELECT convalidated validated,condeferrable deferrable,condeferred deferred,pg_get_constraintdef(con.oid) definition
    FROM pg_constraint con JOIN pg_class rel ON rel.oid=con.conrelid JOIN pg_namespace n ON n.oid=rel.relnamespace
    WHERE n.nspname=$1 AND rel.relname='ListingPhoto' AND con.contype='c'`, [schema])).rows;
  const acceptedChecks = new Set([
    'CHECK ((("position" >= 0) AND ("position" <= 14)))',
    'CHECK (((position >= 0) AND (position <= 14)))',
  ]);
  if (checks.length !== 1 || !checks[0]!.validated || checks[0]!.deferrable || checks[0]!.deferred
    || !acceptedChecks.has(checks[0]!.definition)) throw new Error("GUARD_PHOTO_SCHEMA_DRIFT");
}

// Provider approval is the one intentionally migrator-written application table.
// No runtime recipe/trigger grants DML; freeze its read-only ACL boundary and
// the exact status projection so altered views cannot disclose approval notes.
async function assertProviderSchemaReadiness(c:pg.Client,schema:string) {
  const unsafe=await c.query(`SELECT 1 FROM pg_catalog.pg_class r JOIN pg_catalog.pg_namespace n ON n.oid=r.relnamespace
    CROSS JOIN LATERAL pg_catalog.aclexplode(coalesce(r.relacl,pg_catalog.acldefault('r',r.relowner))) a
    WHERE n.nspname=$1 AND r.relname IN ('ProviderApproval','TCGCSVSyncStatus') AND a.grantee<>r.relowner
      AND (a.grantee=0 OR a.privilege_type<>'SELECT' OR a.is_grantable OR r.relname='ProviderApproval')
    UNION ALL
    SELECT 1 FROM pg_catalog.pg_class r JOIN pg_catalog.pg_namespace n ON n.oid=r.relnamespace
    JOIN pg_catalog.pg_attribute col ON col.attrelid=r.oid AND col.attnum>0 AND NOT col.attisdropped
    CROSS JOIN LATERAL pg_catalog.aclexplode(col.attacl) a
    WHERE n.nspname=$1 AND r.relname IN ('ProviderApproval','TCGCSVSyncStatus') AND a.grantee<>r.relowner
      AND (a.grantee=0 OR a.privilege_type<>'SELECT' OR a.is_grantable OR (r.relname='ProviderApproval' AND col.attname='approval_ref'))`,[schema]);
  if(unsafe.rowCount)throw new Error('PROVIDER_APPROVAL_ACL_DRIFT');
  const path=(await c.query<{path:string}>("SELECT current_setting('search_path') path")).rows[0]!.path;
  try {
    // Deparser qualification must not depend on the caller's search path.
    await c.query("SET LOCAL search_path TO pg_catalog");
    const views=(await c.query<{definition:string;reloptions:string[];same_owner:boolean}>(`SELECT pg_get_viewdef(v.oid,false) definition,v.reloptions,v.relowner=t.relowner same_owner
      FROM pg_class v JOIN pg_namespace n ON n.oid=v.relnamespace
      JOIN pg_class t ON t.relnamespace=v.relnamespace AND t.relname='ProviderApproval'
      WHERE n.nspname=$1 AND v.relname='TCGCSVSyncStatus'`,[schema])).rows;
    const row=views[0];
    if(views.length!==1||!row?.same_owner||JSON.stringify(row.reloptions)!==JSON.stringify(['security_barrier=true'])
      ||createHash('sha256').update(row.definition.replaceAll(schema,'@app@')).digest('hex')!==providerObjects.TCGCSVSyncStatus.definition_sha256)
      throw new Error('PROVIDER_STATUS_VIEW_DRIFT');
  } finally {await c.query("SELECT set_config('search_path',$1,true)",[path]);}
}

// Migrator-only installation, no login/credential creation, command registration
// or runtime grants. Distinct preexisting NOLOGIN identity is mandatory. This is
// a local provisioning contract, not evidence of production cutover (B9).
export async function provisionGuardOwner(c: pg.Client, schema: string, owner: string) {
  if (c.getTransactionStatus() !== "I") throw new Error("PROVISION_REQUIRES_IDLE_CONNECTION");
  const priv = `${schema}_guard`;
  await c.query("BEGIN");
  try {
    // Frozen installed application inventory, not a whitelist learned from the
    // live database. New tables/views/partitions/columns need explicit review.
    // Prisma's migration ledger is tooling-owned, never a runtime domain table.
    const objects = (await c.query<{name:string;kind:string;columns:string[]}>(`SELECT r.relname name,r.relkind::text kind,
      ARRAY(SELECT attname::text FROM pg_catalog.pg_attribute WHERE attrelid=r.oid AND attnum>0 AND NOT attisdropped ORDER BY attname) columns
      FROM pg_catalog.pg_class r JOIN pg_catalog.pg_namespace n ON n.oid=r.relnamespace
      WHERE n.nspname=$1 AND r.relkind IN ('r','p','v','m','f','S') AND r.relname<>'_prisma_migrations' ORDER BY r.relname`,[schema])).rows;
    const frozen = Object.entries({...protectedObjects,...deletionObjects,...retirementObjects,...providerObjects}).map(([name,value])=>({name,kind:value.kind,columns:[...value.columns].sort()})).sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0);
    if (JSON.stringify(objects)!==JSON.stringify(frozen)) throw new Error("GUARD_OBJECT_DRIFT");
    await assertPhotoSchemaReadiness(c, schema);
    await assertProviderSchemaReadiness(c,schema);
    const roles = await c.query<{ unsafe: boolean }>(`SELECT (rolcanlogin OR rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls
      OR EXISTS(SELECT 1 FROM pg_auth_members WHERE member=r.oid OR roleid=r.oid)
      OR EXISTS(SELECT 1 FROM pg_namespace n WHERE n.nspname<>$3 AND has_schema_privilege(r.oid,n.oid,'CREATE'))
      OR EXISTS(SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE p.proowner=r.oid AND n.nspname NOT IN ($2,$3))
      OR EXISTS(SELECT 1 FROM pg_namespace WHERE nspname=$2 AND nspowner=r.oid)) unsafe FROM pg_roles r WHERE rolname=$1`, [owner,schema,priv]);
    if (roles.rows.length !== 1 || roles.rows[0]!.unsafe) throw new Error("UNSAFE_GUARD_OWNER");
    const entries = await c.query<{ signature: string; safe: boolean }>(`SELECT p.proname||'('||pg_catalog.oidvectortypes(p.proargtypes)||')' signature,
      p.provolatile='v' AND p.prosecdef AND p.proconfig=ARRAY['search_path=pg_catalog']
      AND NOT EXISTS(SELECT 1 FROM aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE') safe
      FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname=$1 AND p.proname=ANY($2::text[])`, [schema,[...entrySignatures,...guardHelperSignatures].map((s) => s.split("(")[0])]);
    const normalized = entries.rows.map((r) => r.signature.replaceAll(" ", "")).sort();
    if (entries.rows.some((r) => !r.safe) || JSON.stringify(normalized)!==JSON.stringify([...entrySignatures,...guardHelperSignatures].sort())) throw new Error("GUARD_FUNCTION_DRIFT");
    const helperEscape=await c.query(`SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
      CROSS JOIN LATERAL aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
      WHERE n.nspname=$1 AND p.proname=ANY($2::text[]) AND a.grantee<>p.proowner AND a.privilege_type='EXECUTE'`,[schema,guardHelperSignatures.map(s=>s.split('(')[0])]);
    if(helperEscape.rowCount) throw new Error("GUARD_FUNCTION_DRIFT");
    const privateFunctions = await c.query<{ name:string; safe:boolean }>(`SELECT p.proname name,
      p.pronargs=0 AND p.prorettype='pg_catalog.trigger'::pg_catalog.regtype AND p.provolatile='v' AND p.prosecdef
      AND p.proconfig=ARRAY['search_path=pg_catalog']
      AND NOT EXISTS(SELECT 1 FROM aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a WHERE a.grantee<>p.proowner AND a.privilege_type='EXECUTE') safe
      FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname=$1 ORDER BY 1`,[priv]);
    if (privateFunctions.rows.some((r)=>!r.safe) || JSON.stringify(privateFunctions.rows.map((r)=>r.name))!==JSON.stringify(["admit_v1","auth_admit_v1","effect_v1","fresh_receipt_v1","lifecycle_v1","principal_v2","read_watermark_effect_v1","subject_admit_v1"])) throw new Error("GUARD_PRIVATE_FUNCTION_DRIFT");
    await assertTriggerInventory(c,schema,priv);
    await assertFunctionBodies(c,schema);
    // This verified NOLOGIN owner is dedicated to this installation; never
    // mutate a shared migration/admin identity's global default privileges.
    await c.query(`ALTER DEFAULT PRIVILEGES FOR ROLE ${q(owner)} REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC`);
    await c.query(`GRANT USAGE,CREATE ON SCHEMA ${q(schema)} TO ${q(owner)}`);
    await c.query(`ALTER SCHEMA ${q(priv)} OWNER TO ${q(owner)}`);
    for (const table of ["command","permission","context","member_user","member_stock","member_row","effect_row","ticket","planned_auth","auth_plan","planned_deal","planned_cost","cost_member","inventory_plan","inventory_lot","planned_adjust","adjust_member","deletion_context"]) {
      await c.query(`ALTER TABLE ${q(priv)}.${q(table)} OWNER TO ${q(owner)}`);
    }
    for (const fn of ["lifecycle_v1()","admit_v1()","auth_admit_v1()","subject_admit_v1()","fresh_receipt_v1()","effect_v1()","principal_v2()","read_watermark_effect_v1()"] as const) {
      await c.query(`ALTER FUNCTION ${q(priv)}.${fn} OWNER TO ${q(owner)}`);
    }
    for (const fn of [...entrySignatures,...guardHelperSignatures]) await c.query(`ALTER FUNCTION ${q(schema)}.${fn} OWNER TO ${q(owner)}`);
    await c.query(`ALTER FUNCTION ${q(schema)}.${deletionPredicate} OWNER TO ${q(owner)}`);
    await c.query(`REVOKE CREATE ON SCHEMA ${q(schema)} FROM ${q(owner)}`);
    for (const [table, columns] of Object.entries(guardColumns)) {
      await c.query(`GRANT SELECT (${columns.map(q).join(",")}) ON ${q(schema)}.${q(table)} TO ${q(owner)}`);
    }
    for (const [table,column] of [["User","id"],["Listing","id"],["Reservation","id"],["Lot","id"],["StockVersion","version"],["WorkerJob","id"],["DeletionRecord","subject_id"]]) {
      await c.query(`GRANT UPDATE (${q(column!)}) ON ${q(schema)}.${q(table!)} TO ${q(owner)}`);
    }
    await c.query(`GRANT INSERT(id,kind,user_id,service_name) ON ${q(schema)}."MutationPrincipal" TO ${q(owner)}`);
    await c.query(`GRANT INSERT(user_id,variant_id,version) ON ${q(schema)}."StockVersion" TO ${q(owner)}`);
    // Inventory planning evaluates this fixed pure CHECK helper as the guard
    // owner. This grants no row writes or scope/owner authority.
    await c.query(`GRANT EXECUTE ON FUNCTION ${q(schema)}.valid_cost(bigint,${q(schema)}."CostProvenance") TO ${q(owner)}`);
    await c.query(`GRANT INSERT(id,email_norm,auth_provider,google_sub,password_hash,disabled_at,operator,created_at) ON ${q(schema)}."User" TO ${q(owner)}`);
    await c.query(`GRANT INSERT(${guardColumns.DeletionRecord.map(q).join(',')}) ON ${q(schema)}."DeletionRecord" TO ${q(owner)}`);
    for (const table of ["Card", "Printing", "Variant", "SourceIdentity", "PricePoint", "Quarantine", "MutationReceipt"] as const) await c.query(`GRANT INSERT(${guardColumns[table].map(q).join(',')}) ON ${q(schema)}.${q(table)} TO ${q(owner)}`);
    await c.query(`GRANT UPDATE(gameplay_fields,name) ON ${q(schema)}."Card" TO ${q(owner)}`);
    await c.query(`GRANT UPDATE(cursor,attempted_count,accepted_count,quarantine_count,retried_count,retries,last_error,snapshot_version,mapping_version,code_version) ON ${q(schema)}."WorkerJob" TO ${q(owner)}`);
    // Freeze all granted application columns, including UPDATE rights needed
    // for SELECT FOR UPDATE. No table-wide or ciphertext repair grants.
    const acl = await c.query<{ table_name: string; column_name: string; broad: boolean; reads: boolean; inserts: boolean; updates: boolean }>(`SELECT t.relname table_name,a.attname column_name,
      has_table_privilege($1,t.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') broad,
      has_column_privilege($1,t.oid,a.attnum,'SELECT') reads,
      has_column_privilege($1,t.oid,a.attnum,'INSERT') inserts,
      has_column_privilege($1,t.oid,a.attnum,'UPDATE') updates
      FROM pg_class t JOIN pg_namespace n ON n.oid=t.relnamespace JOIN pg_attribute a ON a.attrelid=t.oid
      WHERE n.nspname=$2 AND t.relkind IN ('r','p','v') AND a.attnum>0 AND NOT a.attisdropped`, [owner,schema]);
    const reads: Readonly<Record<string,readonly string[]>> = guardColumns;
    const writes: Readonly<Record<string,readonly string[]>> = { User:["id"], Listing:["id"], Reservation:["id"], Lot:["id"], StockVersion:["version"], WorkerJob:["id","cursor","attempted_count","accepted_count","quarantine_count","retried_count","retries","last_error","snapshot_version","mapping_version","code_version"], Card:["gameplay_fields","name"], DeletionRecord:["subject_id"] };
    const inserts: Readonly<Record<string,readonly string[]>> = { Card:guardColumns.Card, Printing:guardColumns.Printing, Variant:guardColumns.Variant, SourceIdentity:guardColumns.SourceIdentity, PricePoint:guardColumns.PricePoint, Quarantine:guardColumns.Quarantine, MutationReceipt:guardColumns.MutationReceipt, DeletionRecord:guardColumns.DeletionRecord, User:["id","email_norm","auth_provider","google_sub","password_hash","disabled_at","operator","created_at"], MutationPrincipal:["id","kind","user_id","service_name"], StockVersion:["user_id","variant_id","version"] };
    if (acl.rows.some((r) => r.broad || r.reads!==(reads[r.table_name]?.includes(r.column_name)??false) || r.updates!==(writes[r.table_name]?.includes(r.column_name)??false) || r.inserts!==(inserts[r.table_name]?.includes(r.column_name)??false))) throw new Error("GUARD_COLUMN_DRIFT");

    await c.query("COMMIT");
  } catch (error) { await c.query("ROLLBACK"); throw error; }
}
