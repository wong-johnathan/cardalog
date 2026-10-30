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
  const facts=(await this.primary.query<{evidence:{plaintext:unknown;digest:string}[]}>('SELECT deletion_evidence_v1($1::uuid,$2::uuid,$3::bigint,$4::bigint,$5::integer) evidence',[...args(expected),limit])).rows[0]!.evidence;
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
