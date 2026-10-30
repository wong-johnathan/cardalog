import 'server-only';
import type { PgRetentionRepository } from '../../server/lifecycle/projection.js';
import { requireAuthorityDependency, type AuthorityOptions } from '../../server/lifecycle/key-deadline.js';
import { batchLimit,currentJournal,sameEvent,suppressionEvent,unavailableRetentionJournalBackend,type RetentionJournalBackend } from '../../server/lifecycle/retention.js';

// One bounded claim; installed SQL owns fencing, leases, backoff and max5.
// Re-deliver identical event after a lost external ACK; never make a new event.
export async function runRetentionJournalBatch(repository:Pick<PgRetentionRepository,'claimJournal'|'acknowledgeJournal'|'journal'>,
 backend:RetentionJournalBackend=unavailableRetentionJournalBackend,limit=100,options:AuthorityOptions={}) {
 batchLimit(limit);await requireAuthorityDependency(backend,options);
 const jobs=await repository.claimJournal(limit);let delivered=0,failed=0;
 for(const job of jobs) {
  try {
   await backend.put(suppressionEvent(job));
   const assertion=await currentJournal(backend,job.event_id,options);
   if(!sameEvent(assertion.event,job)) throw new Error('JOURNAL_EVENT_CONFLICT');
   await repository.acknowledgeJournal(job,true);delivered++;
  } catch(error) {
   // Fresh primary recovery before treating an uncertain ACK as a failure.
   const current=await repository.journal(job.event_id);
   if(current && sameEvent(current,job) && current.status==='DELIVERED') {delivered++;continue;}
   const message=error instanceof Error?error.message:'';
   const code=['JOURNAL_EVENT_CONFLICT','INVALID_JOURNAL_ATTESTATION','STALE_JOURNAL_ATTESTATION','INVALID_JOURNAL_EVENT'].includes(message)?'INVARIANT_FAILURE':'TRANSIENT';
   await repository.acknowledgeJournal(job,false,code);failed++;
  }
 }
 return {claimed:jobs.length,delivered,failed,evidence:backend.evidence};
}
