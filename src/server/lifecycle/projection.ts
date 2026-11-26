import 'server-only';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { IdSchema } from '../../contracts/common.js';
import type { DeletionCheckpoint, DeletionRepository, FinalizationProposal, FinalizationRecovery, Reconciliation } from './service.js';

// A separate dependency from deadline scheduling. Retention owns the external
// implementation. Neither this repository nor SQL implements local encryption.
export interface DeletionEnvelopeWriter {
 seal(subjectId:string,opaqueId:string,schemaVersion:1,plaintext:Uint8Array):Promise<Readonly<{encrypted_payload:Uint8Array;key_ref:string}>>;
}
const unavailableEnvelope:DeletionEnvelopeWriter=Object.freeze({async seal():Promise<never>{throw new Error('DELETION_ENVELOPE_UNAVAILABLE');}});
const args=(d:DeletionCheckpoint)=>[d.subject_id,d.run_id,d.fence,d.checkpoint_version];

// Subject-private SQL/envelope contract only, never a public/export DTO. No
// actor/contact/free text, raw lot/allocation/receipt IDs or arbitrary row JSON.
type Provenance='UNKNOWN'|'RECORDED_ZERO'|'RECORDED';
type FinancialMinimum=Readonly<{proceeds_cents:string;cost_cents:string;gross_cents:string}>;
type AcceptedAllocationMinimum=Readonly<{ordinal:number;quantity:number;source_unit_cost_cents:string|null;cost_provenance:Provenance;effective_unit_cost_cents:string;defaulted:boolean;lot_cost_version:number}>;
type CostCorrectionMinimum=Readonly<{allocation_ordinals:readonly number[];before_cents:string|null;after_cents:string|null;before_provenance:Provenance;after_provenance:Provenance;prior_cost_version:number;created_at:string}>;
// COMPACTED denotes available survivor truth, not reconstructed original history.
// Its empty accepted revision/allocation arrays must not be read as proof that
// no original acceptance existed; that removed chain is intentionally absent.
type PrivateMinimumBase=Readonly<{evidence_version:1;evidence_source?:'COMPACTED';terminal_effect_id:string;outcome:'COMPLETED'|'CANCELLED';variant_id:string;condition:string;quantity:number;agreed_unit_price_cents:string;completed_at:string|null;cost_corrections:readonly CostCorrectionMinimum[]}>;
export type DeletionPrivateMinimum=PrivateMinimumBase & (
 Readonly<{role:'SELLER';accepted_revisions:readonly Readonly<{revision_no:number;cause:string;quantity:number;agreed_unit_price_cents:string;effective_cost_total_cents:string;recorded_quantity:number;defaulted_quantity:number;accepted_at:string;allocations:readonly AcceptedAllocationMinimum[]}>[];sale_allocations:readonly Omit<AcceptedAllocationMinimum,'lot_cost_version'>[];ledger:(FinancialMinimum & Readonly<{kind:string;quantity:number}>)|null;financial_corrections:readonly Readonly<{created_at:string;before:FinancialMinimum;after:FinancialMinimum}>[]}> |
 Readonly<{role:'BUYER';acquisition:Readonly<{accepted_quantity:number;accepted_unit_cost_cents:string;accepted_cost_provenance:Exclude<Provenance,'UNKNOWN'>;current_quantity:number;current_unit_cost_cents:string|null;current_cost_provenance:Provenance;cost_version:number;acquired_at:string}>|null}>
);

export class PgDeletionRepository implements DeletionRepository {
 constructor(private readonly primary:pg.Pool,private readonly envelope:DeletionEnvelopeWriter=unavailableEnvelope) {}
 private async transaction<T>(body:(client:pg.PoolClient)=>Promise<T>):Promise<T> {
  const c=await this.primary.connect();let failed=false;
  try {await c.query('BEGIN ISOLATION LEVEL READ COMMITTED');const result=await body(c);await c.query('COMMIT');return result;}
  catch(error) {failed=true;try{await c.query('ROLLBACK');}catch{/* outcome recovered using a new primary checkout */}throw error;}
  finally {c.release(failed);}
 }
 private async readOn(c:Pick<pg.PoolClient,'query'>,subject:string):Promise<DeletionCheckpoint> {
  IdSchema.parse(subject);
  return (await c.query<{checkpoint:DeletionCheckpoint}>('SELECT deletion_read_v1($1::uuid) checkpoint',[subject])).rows[0]!.checkpoint;
 }
 read(subject:string) {return this.readOn(this.primary,subject);}
 async disable(expected:DeletionCheckpoint) {
  return this.transaction(async c=>{await c.query('SELECT deletion_disable_v1($1::uuid,$2::uuid,$3::bigint,$4::bigint)',args(expected));return this.readOn(c,expected.subject_id);});
 }
 async project(expected:DeletionCheckpoint,limit:number) {
  if(!Number.isInteger(limit)||limit<1||limit>100) throw new Error('INVALID_BATCH_LIMIT');
  const facts=(await this.primary.query<{evidence:{plaintext:DeletionPrivateMinimum;digest:string}[]}>('SELECT deletion_evidence_v1($1::uuid,$2::uuid,$3::bigint,$4::bigint,$5::integer) evidence',[...args(expected),limit])).rows[0]!.evidence;
  const envelopes:{digest:string;opaque_evidence_id:string;key_ref:string;ciphertext:string}[]=[];
  for(const fact of facts) {
   const id=randomUUID();const plaintext=Buffer.from(JSON.stringify(fact.plaintext));
   try {
    const sealed=await this.envelope.seal(expected.subject_id,id,1,plaintext);
    if(sealed.encrypted_payload.byteLength<1 || sealed.encrypted_payload.byteLength>1048576 || !sealed.key_ref || sealed.key_ref.length>512) throw new Error('INVALID_DELETION_ENVELOPE');
    envelopes.push({digest:fact.digest,opaque_evidence_id:id,key_ref:sealed.key_ref,ciphertext:Buffer.from(sealed.encrypted_payload).toString('hex')});
   } finally {plaintext.fill(0);}
  }
  return this.transaction(async c=>{
   if(facts.length || expected.phase==='ACCESS_DISABLED') await c.query('SELECT deletion_project_v1($1::uuid,$2::uuid,$3::bigint,$4::bigint,$5::integer,$6::jsonb)',[...args(expected),limit,JSON.stringify(envelopes)]);
   else await c.query('SELECT deletion_cleanup_v1($1::uuid,$2::uuid,$3::bigint,$4::bigint,$5::integer)',[...args(expected),limit]);
   return this.readOn(c,expected.subject_id);
  });
 }
 async reconcile(expected:DeletionCheckpoint):Promise<Reconciliation> {
  return (await this.primary.query<{inventory:Reconciliation}>('SELECT deletion_reconcile_v1($1::uuid,$2::uuid,$3::bigint,$4::bigint) inventory',args(expected))).rows[0]!.inventory;
 }
 // Separately provisioned DeletionReplay.v1; never automatically retries poison
 // or external ambiguity. SQL preserves the cursor and bounds total attempts.
 async replay(expected:DeletionCheckpoint):Promise<DeletionCheckpoint> {
  await this.primary.query('SELECT deletion_replay_v1($1::uuid,$2::uuid,$3::bigint,$4::bigint)',args(expected));
  return this.read(expected.subject_id);
 }
 async finalize(expected:DeletionCheckpoint,prepare:(proposal:FinalizationProposal)=>Promise<void>) {
  return this.transaction(async c=>{
   const proposal=(await c.query<{proposal:FinalizationProposal}>('SELECT deletion_propose_v1($1::uuid,$2::uuid,$3::bigint,$4::bigint) proposal',args(expected))).rows[0]!.proposal;
   await prepare(proposal);
   await c.query('SELECT deletion_finalize_v1($1::uuid,$2::uuid)',[expected.subject_id,proposal.event_id]);
   return this.readOn(c,expected.subject_id);
  });
 }
 async recoverFinalization(subject:string,event:string):Promise<FinalizationRecovery> {
  // Fresh checkout, autocommit primary read, never reuses the uncertain tx.
  const c=await this.primary.connect();
  try {const d=await this.readOn(c,subject);return {outcome:d.finalization_event_id===event && ['DELETED_COMPLETE','PURGED'].includes(d.phase)?'COMMITTED':d.finalization_event_id===null?'ROLLED_BACK':'UNKNOWN',checkpoint:d};}
  finally {c.release();}
 }
 async quarantine(expected:DeletionCheckpoint,code:'FINALIZATION_RECONCILIATION_REQUIRED',proposal:FinalizationProposal) {
  if(code!=='FINALIZATION_RECONCILIATION_REQUIRED') throw new Error('INVALID_FAILURE_CODE');
  await this.primary.query('SELECT deletion_quarantine_v1($1::uuid,$2::uuid,$3::bigint,$4::bigint,$5::jsonb)',[...args(expected),JSON.stringify(proposal)]);
 }
}

// Shared low-level SQL surface for the retention owner. No method authenticates
// external attestations, decrypts, unseals traffic or proves physical destruction.
// Retention's higher layer MUST verify fresh external key/journal/envelope state.
export type RetentionJournalEvent=Readonly<{
 event_id:string;subject_id:string;effective_deleted_at:string;purge_at:string;
 status:'PENDING'|'DELIVERED'|'QUARANTINED';run_id:string|null;fence:string;attempts:number;
}>;
export type RetentionInventoryItem=Readonly<{
 id:string;kind:'BACKUP'|'OBJECT_VERSION'|'JOURNAL';opaque_ref:string;subject_id:string;
 created_at:string;expires_at:string;observed_deleted_at:string|null;
 status:'UNKNOWN'|'PRESENT'|'DELETED'|'QUARANTINED';fence:string;
}>;
export type RetainedCiphertext=Readonly<{subject_id:string;opaque_evidence_id:string;key_ref:string;ciphertext:string;purge_at:string}>;
export type ObjectCleanupAuthorization=Readonly<{opaque_ref:string;cleanup_class:'EXISTING_OBJECT';not_before:null}>|Readonly<{opaque_ref:string;cleanup_class:'PENDING_UPLOAD';not_before:string}>;
const authorityTimestamp=(value:unknown):value is string=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/.test(value);
function parseObjectCleanupAuthorization(value:unknown):ObjectCleanupAuthorization {
 if(typeof value!=='object'||value===null||Array.isArray(value)) throw new Error('INVALID_CLEANUP_AUTHORIZATION');
 const row=value as Record<string,unknown>;
 if(Object.keys(row).length!==3||!Object.hasOwn(row,'opaque_ref')||!Object.hasOwn(row,'cleanup_class')||!Object.hasOwn(row,'not_before')||typeof row.opaque_ref!=='string'||!row.opaque_ref) throw new Error('INVALID_CLEANUP_AUTHORIZATION');
 if(row.cleanup_class==='EXISTING_OBJECT'&&row.not_before===null) return {opaque_ref:row.opaque_ref,cleanup_class:row.cleanup_class,not_before:null};
 if(row.cleanup_class==='PENDING_UPLOAD'&&authorityTimestamp(row.not_before)) return {opaque_ref:row.opaque_ref,cleanup_class:row.cleanup_class,not_before:row.not_before};
 throw new Error('INVALID_CLEANUP_AUTHORIZATION');
}
// g02-key-access-r1: admission is a NEW current-clock decision on every read.
// A previously admitted/buffered ciphertext can arrive after purge_at; it carries
// no key/plaintext or reusable permission. key_ref is an opaque identifier only.
// A separate trusted authority must reauthorize every decrypt/key decision using
// committed state and current time after waits. There is no such backend here;
// this SQL adapter must never be represented as a key/decrypt implementation.
// Migration025 admits this exact server-observed top-level statement only.
// Do not wrap/reformat/comment/compose it or use SQL PREPARE/DECLARE/CTAS. Use
// bound parameters through the extended protocol; unknown shapes fail closed.
export const retainedCiphertextReadSql='SELECT retention_read_v1($1::uuid,$2::uuid,$3::uuid) result';
export class PgRetentionRepository {
 constructor(private readonly primary:pg.Pool) {}
 private async call<T>(sql:string,values:unknown[]):Promise<T> {return (await this.primary.query<{result:T}>(sql,values)).rows[0]!.result;}
 async readCiphertext(subject:string,evidence:string,request:string=randomUUID()):Promise<RetainedCiphertext> {
  [subject,evidence,request].forEach(id=>IdSchema.parse(id));
  // Separate pool autocommits are intentional. SQL rejects an audit issued in
  // the same transaction as delivery; failure/rollback cannot erase the audit.
  await this.primary.query('SELECT retention_audit_v1($1::uuid,$2::uuid,$3::uuid)',[subject,evidence,request]);
  return this.call(retainedCiphertextReadSql,[subject,evidence,request]);
 }
 claimJournal(limit:number):Promise<RetentionJournalEvent[]> {return this.call('SELECT retention_claim_journal_v1($1::integer) result',[limit]);}
 journal(event:string):Promise<RetentionJournalEvent|null> {return this.call('SELECT retention_journal_v1($1::uuid) result',[event]);}
 async acknowledgeJournal(event:RetentionJournalEvent,success:boolean,code:'TRANSIENT'|'UNAVAILABLE'|'INVARIANT_FAILURE'|null=null):Promise<void> {
  await this.primary.query('SELECT retention_ack_journal_v1($1::uuid,$2::uuid,$3::bigint,$4::timestamptz,$5::timestamptz,$6::boolean,$7::text)',[event.event_id,event.run_id,event.fence,event.effective_deleted_at,event.purge_at,success,code]);
 }
 registerInventory(input:Readonly<{id:string;kind:RetentionInventoryItem['kind'];opaque_ref:string;subject_id:string;created_at:string;expires_at:string}>):Promise<RetentionInventoryItem> {
  return this.call('SELECT retention_register_inventory_v1($1::uuid,$2::text,$3::text,$4::uuid,$5::timestamptz,$6::timestamptz) result',[input.id,input.kind,input.opaque_ref,input.subject_id,input.created_at,input.expires_at]);
 }
 observeInventory(id:string,fence:string,deleted:boolean):Promise<RetentionInventoryItem> {return this.call('SELECT retention_observe_inventory_v1($1::uuid,$2::bigint,$3::boolean) result',[id,fence,deleted]);}
 reconcileInventory(subject:string,ids:readonly string[]):Promise<Readonly<{verified:true;manifest_digest:string;item_count:number}>> {return this.call('SELECT retention_reconcile_inventory_v1($1::uuid,$2::uuid[]) result',[subject,ids]);}
 inventory(subject:string):Promise<Readonly<{items:readonly RetentionInventoryItem[];verified:boolean}>> {return this.call('SELECT retention_inventory_state_v1($1::uuid) result',[subject]);}
 due(limit:number):Promise<readonly Pick<DeletionCheckpoint,'subject_id'|'run_id'|'fence'|'checkpoint_version'|'phase'|'failure_status'>[]> {return this.call('SELECT retention_due_v1($1::integer) result',[limit]);}
 suppressRestore(event:Pick<RetentionJournalEvent,'subject_id'|'event_id'|'effective_deleted_at'|'purge_at'>,limit:number):Promise<Readonly<{subject_id:string;scrubbed:boolean;sealed:true}>> {
  return this.call('SELECT restore_suppress_v1($1::uuid,$2::uuid,$3::timestamptz,$4::timestamptz,$5::integer) result',[event.subject_id,event.event_id,event.effective_deleted_at,event.purge_at,limit]);
 }
 async finishRestore(expected:DeletionCheckpoint):Promise<void> {await this.primary.query('SELECT restore_finish_v1($1::uuid,$2::uuid,$3::bigint,$4::bigint)',args(expected));}
 purge(expected:DeletionCheckpoint,limit:number):Promise<Readonly<{removed:number;done:boolean}>> {return this.call('SELECT retention_purge_v1($1::uuid,$2::uuid,$3::bigint,$4::bigint,$5::integer) result',[...args(expected),limit]);}
 abandonStaging(expected:DeletionCheckpoint,limit:number):Promise<Readonly<{removed:number;quarantined:true}>> {return this.call('SELECT retention_abandon_staging_v1($1::uuid,$2::uuid,$3::bigint,$4::bigint,$5::integer) result',[...args(expected),limit]);}
 claimCleanup(limit:number):Promise<readonly Readonly<{id:string;run_id:string;fence:string;kind:string;opaque_ref:string;attempts:number}>[]> {return this.call('SELECT retention_claim_cleanup_v1($1::integer) result',[limit]);}
 async replayObjectCleanup(input:Readonly<{id:string;expected_fence:string;request_id:string;reason:'ADAPTER_RECOVERED'|'INVENTORY_RECONCILED'|'FALSE_INVARIANT_CORRECTED'}>):Promise<Readonly<{id:string;run_id:string;fence:string;kind:string;opaque_ref:string;attempts:number}>> {
  [input.id,input.request_id].forEach(id=>IdSchema.parse(id));
  return this.call('SELECT retention_replay_object_cleanup_v1($1::uuid,$2::bigint,$3::uuid,$4::text) result',[input.id,input.expected_fence,input.request_id,input.reason]);
 }
 async authorizeObjectCleanup(job:Readonly<{id:string;run_id:string;fence:string}>):Promise<string> {const row=await this.call<string>('SELECT retention_authorize_object_cleanup_v1($1::uuid,$2::uuid,$3::bigint) result',[job.id,job.run_id,job.fence]);return row;}
 async authorizeObjectCleanupV2(job:Readonly<{id:string;run_id:string;fence:string}>):Promise<ObjectCleanupAuthorization> {
  return parseObjectCleanupAuthorization(await this.call<unknown>('SELECT retention_authorize_object_cleanup_v2($1::uuid,$2::uuid,$3::bigint) result',[job.id,job.run_id,job.fence]));
 }
 async finishPendingUploadCleanup(job:Readonly<{id:string;run_id:string;fence:string}>):Promise<void> {
  await this.primary.query('SELECT retention_finish_pending_upload_cleanup_verified_v1($1::uuid,$2::uuid,$3::bigint)',[job.id,job.run_id,job.fence]);
 }
 async finishCleanup(job:Readonly<{id:string;run_id:string;fence:string;kind?:string}>,success:boolean,code:'TRANSIENT'|'UNAVAILABLE'|'INVARIANT_FAILURE'|null=null):Promise<void> {
  if(success && job.kind==='OBJECT') await this.primary.query('SELECT retention_finish_object_cleanup_verified_v1($1::uuid,$2::uuid,$3::bigint)',[job.id,job.run_id,job.fence]);
  else await this.primary.query('SELECT retention_finish_cleanup_v1($1::uuid,$2::uuid,$3::bigint,$4::boolean,$5::text)',[job.id,job.run_id,job.fence,success,code]);
 }
}
