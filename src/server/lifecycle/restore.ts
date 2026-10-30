import 'server-only';
import type { PgRetentionRepository } from './projection.js';
import { DeletionService, type DeletionRepository } from './service.js';
import { requireCurrentDeadline, unavailableSubjectKeyDeadlineBackend, authorityNow, deadlineMicros, type SubjectKeyDeadlineBackend, type AuthorityOptions } from './key-deadline.js';
import { currentJournal, batchLimit, unavailableRetentionJournalBackend, type RetentionJournalBackend } from './retention.js';

// Per-event suppression only. This deliberately exposes NO traffic-unseal API.
// A deployment must independently seal network access and prove a COMPLETE
// current external journal/inventory import, stock/FK/clock reconciliation and
// absence of restored credentials before a separately authorized traffic gate.
export class RestoreService {
 constructor(private readonly repository:Pick<PgRetentionRepository,'suppressRestore'|'finishRestore'|'purge'|'inventory'>,
  private readonly deletion?:DeletionRepository,
  private readonly key:SubjectKeyDeadlineBackend=unavailableSubjectKeyDeadlineBackend,
  private readonly journal:RetentionJournalBackend=unavailableRetentionJournalBackend,
  private readonly options:AuthorityOptions={}) {}
 async step(eventId:string,limit=100):Promise<Readonly<{sealed:true;event_id:string;outcome:'SUPPRESSED'|'PROGRESSED'|'INVENTORY_REQUIRED'|'RECONCILED'}>> {
  batchLimit(limit);
  const assertion=await currentJournal(this.journal,eventId,this.options);
  await requireCurrentDeadline(this.key,{subject_id:assertion.event.subject_id,key_ref:assertion.key_ref,purge_at:assertion.event.purge_at},this.options,true);
  await this.repository.suppressRestore(assertion.event,limit);
  const result={sealed:true as const,event_id:eventId};
  if(!this.deletion) return {...result,outcome:'SUPPRESSED'};
  const checkpoint=await this.deletion.read(assertion.event.subject_id);
  if(checkpoint.failure_status) throw new Error('RESTORE_QUARANTINED');
  // Completed snapshots must revalidate raw state and apply the imported
  // suppression too. Phase/inventory alone cannot establish restore completion.
  if(checkpoint.phase==='RECONCILING' || checkpoint.phase==='DELETED_COMPLETE' || checkpoint.phase==='PURGED') await this.repository.finishRestore(checkpoint);
  if(checkpoint.phase==='RECONCILING') return {...result,outcome:'PROGRESSED'};
  if(checkpoint.phase==='DELETED_COMPLETE') {
   if(deadlineMicros(authorityNow(this.options))<deadlineMicros(assertion.event.purge_at)) return {...result,outcome:'SUPPRESSED'};
   await this.repository.purge(checkpoint,limit);
  }
  else if(checkpoint.phase!=='PURGED') await new DeletionService(this.deletion).step(checkpoint,limit);
  else {
   const inventory=await this.repository.inventory(checkpoint.subject_id);
   return {...result,outcome:inventory.verified?'RECONCILED':'INVENTORY_REQUIRED'};
  }
  return {...result,outcome:'PROGRESSED'};
 }
}
