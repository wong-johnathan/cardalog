import 'server-only';
import { randomUUID } from 'node:crypto';
import type { PgRetentionRepository, RetentionJournalEvent, RetentionInventoryItem } from './projection.js';
import type { DeletionFinalizationAuthority, FinalizationProposal } from './service.js';
import { unavailableSubjectKeyDeadlineBackend, requireRetentionLaunch, requireAuthorityDependency, requireCurrentDeadline, authorityNow, deadlineMicros, type AuthorityDependency, type AuthorityOptions, type SubjectKeyDeadlineBackend } from './key-deadline.js';
import { unavailableRetentionEnvelopeBackend, type RetentionEnvelopeBackend } from './envelope.js';

export type SuppressionEvent=Pick<RetentionJournalEvent,'event_id'|'subject_id'|'effective_deleted_at'|'purge_at'>;
export function suppressionEvent(event:SuppressionEvent):SuppressionEvent {
 return {event_id:event.event_id,subject_id:event.subject_id,effective_deleted_at:event.effective_deleted_at,purge_at:event.purge_at};
}
export type JournalAssertion=Readonly<{event:SuppressionEvent;key_ref:string;nonce:string;observed_at:string;proof:string}>;
// Independent non-rewindable journal. Prepare/put MUST reject an event or subject
// retry with changed timestamps. A DB delivery ledger is not this authority.
export interface RetentionJournalBackend extends AuthorityDependency {
 put(event:SuppressionEvent):Promise<void>;
 current(eventId:string,nonce:string):Promise<JournalAssertion>;
 verify(assertion:JournalAssertion,nonce:string):Promise<boolean>;
}
const unavailable=async():Promise<never>=>{throw new Error('RETENTION_JOURNAL_UNAVAILABLE');};
export const unavailableRetentionJournalBackend:RetentionJournalBackend=Object.freeze({evidence:'UNAVAILABLE',readiness:unavailable,put:unavailable,current:unavailable,verify:unavailable});
export function batchLimit(limit:number):number {
 if(!Number.isInteger(limit)||limit<1||limit>100) throw new Error('INVALID_BATCH_LIMIT');
 return limit;
}
export async function currentJournal(backend:RetentionJournalBackend,eventId:string,options:AuthorityOptions={}):Promise<JournalAssertion> {
 await requireAuthorityDependency(backend,options);
 const nonce=randomUUID();const assertion=await backend.current(eventId,nonce);
 if(!assertion || !assertion.event || assertion.event.event_id!==eventId || assertion.nonce!==nonce || typeof assertion.proof!=='string' || !assertion.proof || typeof assertion.key_ref!=='string' || !assertion.key_ref || (await backend.verify(assertion,nonce))!==true) throw new Error('INVALID_JOURNAL_ATTESTATION');
 const observed=deadlineMicros(assertion.observed_at),now=deadlineMicros(authorityNow(options));
 if(observed>now || now-observed>30_000_000n) throw new Error('STALE_JOURNAL_ATTESTATION');
 if(deadlineMicros(assertion.event.effective_deleted_at)>=deadlineMicros(assertion.event.purge_at)) throw new Error('INVALID_JOURNAL_EVENT');
 return assertion;
}
export function sameEvent(a:SuppressionEvent,b:SuppressionEvent):boolean {
 return a.subject_id===b.subject_id && a.event_id===b.event_id && a.effective_deleted_at===b.effective_deleted_at && a.purge_at===b.purge_at;
}
export class RetentionFinalizationAuthority implements DeletionFinalizationAuthority {
 constructor(private readonly key:SubjectKeyDeadlineBackend=unavailableSubjectKeyDeadlineBackend,
  private readonly envelope:RetentionEnvelopeBackend=unavailableRetentionEnvelopeBackend,
  private readonly journal:RetentionJournalBackend=unavailableRetentionJournalBackend,private readonly options:AuthorityOptions={}) {}
 async prepare(proposal:FinalizationProposal):Promise<void> {
  // All availability checks precede irreversible external effects. Any uncertain
  // prepare failure is recovered/quarantined by the existing DeletionService.
  if(!this.options.allowNonSecurity) await requireRetentionLaunch(this.key,this.envelope,this.journal);
  await requireAuthorityDependency(this.key,this.options);
  await requireAuthorityDependency(this.envelope,this.options);
  await requireAuthorityDependency(this.journal,this.options);
  if(deadlineMicros(proposal.effective_deleted_at)>=deadlineMicros(proposal.purge_at) || (await this.envelope.verifyInventory(proposal.subject_id,proposal.key_refs))!==true) throw new Error('INVALID_ENVELOPE_INVENTORY');
  const scheduled=await this.key.schedule({subject_id:proposal.subject_id,purge_at:proposal.purge_at,idempotency_key:proposal.event_id});
  // Schedule response alone is NOT trusted. Authenticate a new live challenge.
  const attested=await requireCurrentDeadline(this.key,{subject_id:proposal.subject_id,key_ref:scheduled.key_ref,purge_at:proposal.purge_at},this.options);
  if(proposal.key_refs.some(ref=>ref!==attested.key_ref)) throw new Error('KEY_INVENTORY_MISMATCH');
  await this.journal.put(suppressionEvent(proposal));
  const assertion=await currentJournal(this.journal,proposal.event_id,this.options);
  if(!sameEvent(assertion.event,proposal) || assertion.key_ref!==attested.key_ref) throw new Error('JOURNAL_EVENT_CONFLICT');
 }
}
// Never dispatch to a backend-controlled instance method. Wiping is best effort:
// detached buffers cannot be overwritten, and JS/runtime/backend copies cannot
// be cryptographically erased here. Cleanup must NEVER replace a safe denial.
const fillPlaintext=Uint8Array.prototype.fill;
function wipePlaintext(bytes:Uint8Array|undefined):void {
 if(bytes===undefined)return;
 try {fillPlaintext.call(bytes,0);}catch { /* Detached/unavailable storage: deny without leaking cleanup errors. */ }
}
export class RetentionService {
 private latestClock:bigint|undefined;
 private checkClock(deadline?:string,now=deadlineMicros(authorityNow(this.options))):void {
  if(this.latestClock!==undefined && now<this.latestClock) throw new Error('RETAINED_READ_DENIED');
  this.latestClock=now;
  if(deadline!==undefined && now>=deadlineMicros(deadline)) throw new Error('RETAINED_READ_DENIED');
 }
 constructor(private readonly repository:Pick<PgRetentionRepository,'readCiphertext'>,
  private readonly key:SubjectKeyDeadlineBackend=unavailableSubjectKeyDeadlineBackend,
  private readonly envelope:RetentionEnvelopeBackend=unavailableRetentionEnvelopeBackend,private readonly options:AuthorityOptions={}) {}
 async read(subject:string,evidenceId:string):Promise<Uint8Array> {
  let plaintext:Uint8Array|undefined;
  let dependenciesReady=false;
  try {
   await requireAuthorityDependency(this.key,this.options);
   await requireAuthorityDependency(this.envelope,this.options);
   dependenciesReady=true;
   this.checkClock();
   // Restricted scalar SQL gate commits audit BEFORE delivering ciphertext, and
   // checks both exact deadlines and phase using clock_timestamp(), not now().
   const row=await this.repository.readCiphertext(subject,evidenceId);
   // Snapshot trusted SQL bindings before external waits. Never cache a permit.
   const evidence=Object.freeze({subject_id:row.subject_id,opaque_evidence_id:row.opaque_evidence_id,key_ref:row.key_ref,purge_at:row.purge_at,ciphertext:row.ciphertext});
   if(evidence.subject_id!==subject || evidence.opaque_evidence_id!==evidenceId || !/^(?:[a-f0-9]{2})+$/i.test(evidence.ciphertext)) throw new Error('RETAINED_READ_DENIED');
   this.checkClock(evidence.purge_at);
   await this.currentDeadline(evidence);
   this.checkClock(evidence.purge_at);
   // Software wrapper ONLY. A real envelope/key service must independently
   // enforce the committed deadline at its own decrypt decision after waits.
   // This interface supplies no service identity, trusted clock or ACL proof.
   const opened=await this.envelope.open(evidence,1);
   // Native typed-array construction copies bytes without invoking the source's
   // fill, iterator or species. Only this owned copy crosses subsequent awaits
   // or returns to the caller. Detached input fails inside the redaction boundary.
   try {
    // Persist completion time even when copying detached input would throw.
    this.checkClock(evidence.purge_at);
    plaintext=new Uint8Array(opened);
   }finally {wipePlaintext(opened);}
   this.checkClock(evidence.purge_at);
   await this.currentDeadline(evidence);
   this.checkClock(evidence.purge_at);
   return plaintext;
  }catch {wipePlaintext(plaintext);throw new Error(dependenciesReady?'RETAINED_READ_DENIED':'RETENTION_AUTHORITY_UNAVAILABLE');}
 }
 private async currentDeadline(evidence:Readonly<{subject_id:string;key_ref:string;purge_at:string}>):Promise<void> {
  try {
   // Record the helper's sampled times BEFORE it can deny equality/rollback.
   // The watermark is software-local, not a trusted/non-rewindable authority.
   await requireCurrentDeadline(this.key,evidence,this.options,false,now=>this.checkClock(evidence.purge_at,now));
  }finally {
   // Failed readiness/current/verify waits must also retain the completion clock.
   this.checkClock(evidence.purge_at);
  }
 }
}
export type InventoryObservation=Readonly<{id:string;fence:string;deleted:boolean;nonce:string;observed_at:string;proof:string}>;
export type InventoryManifest=Readonly<{subject_id:string;ids:readonly string[];nonce:string;observed_at:string;proof:string}>;
export interface RetentionInventoryBackend extends AuthorityDependency {
 // Complete current external asset set; includes unknown/unregistered assets so
 // the DB cannot falsely reconcile a partial or restored inventory snapshot.
 manifest(subject:string,nonce:string):Promise<InventoryManifest>;
 verifyManifest(manifest:InventoryManifest,nonce:string):Promise<boolean>;
 // Must observe the complete registered asset, never infer deletion from date.
 observe(item:RetentionInventoryItem,nonce:string):Promise<InventoryObservation>;
 verify(observation:InventoryObservation,item:RetentionInventoryItem,nonce:string):Promise<boolean>;
}
const noInventory=async():Promise<never>=>{throw new Error('RETENTION_INVENTORY_UNAVAILABLE');};
export const unavailableRetentionInventoryBackend:RetentionInventoryBackend=Object.freeze({evidence:'UNAVAILABLE',readiness:noInventory,manifest:noInventory,verifyManifest:noInventory,observe:noInventory,verify:noInventory});
export async function reconcileRetentionInventory(repository:Pick<PgRetentionRepository,'inventory'|'observeInventory'|'reconcileInventory'>,subject:string,
 backend:RetentionInventoryBackend=unavailableRetentionInventoryBackend,options:AuthorityOptions={}) {
 await requireAuthorityDependency(backend,options);
 const inventory=await repository.inventory(subject);
 if(inventory.items.length>100) throw new Error('INVENTORY_CAPACITY_EXCEEDED');
 const nonce=randomUUID();const manifest=await backend.manifest(subject,nonce);
 if(manifest.subject_id!==subject || manifest.nonce!==nonce || typeof manifest.proof!=='string' || !manifest.proof || !Array.isArray(manifest.ids) || (await backend.verifyManifest(manifest,nonce))!==true) throw new Error('INVALID_INVENTORY_ATTESTATION');
 const at=deadlineMicros(manifest.observed_at),now=deadlineMicros(authorityNow(options));
 if(at>now || now-at>30_000_000n) throw new Error('STALE_INVENTORY_ATTESTATION');
 const ids=new Set(manifest.ids);
 if(ids.size!==manifest.ids.length || ids.size!==inventory.items.length || inventory.items.some(item=>!ids.has(item.id))) throw new Error('INVENTORY_MANIFEST_MISMATCH');
 for(const item of inventory.items) {
  // DELETED is terminal in the guarded SQL contract. Preserve its committed
  // observation/fence on retry, but authenticate the COMPLETE manifest above
  // even when every row is terminal; a partial/unknown asset set never seals.
  if(item.status==='DELETED') continue;
  const nonce=randomUUID();const observed=await backend.observe(item,nonce);
  if(observed.id!==item.id || observed.fence!==item.fence || observed.nonce!==nonce || typeof observed.proof!=='string' || !observed.proof || typeof observed.deleted!=='boolean' || (await backend.verify(observed,item,nonce))!==true) throw new Error('INVALID_INVENTORY_ATTESTATION');
  const now=deadlineMicros(authorityNow(options)),at=deadlineMicros(observed.observed_at);
  if(at>now || now-at>30_000_000n) throw new Error('STALE_INVENTORY_ATTESTATION');
  // SQL fences every observation and enforces 30-day expiry/journal retirement.
  await repository.observeInventory(item.id,item.fence,observed.deleted);
 }
 return repository.reconcileInventory(subject,inventory.items.map(item=>item.id));
}
