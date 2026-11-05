import 'server-only';
import { randomUUID } from 'node:crypto';
import type { PgRetentionRepository } from '../../server/lifecycle/projection.js';
import type { DeletionRepository } from '../../server/lifecycle/service.js';
import { requireAuthorityDependency, authorityNow, deadlineMicros, type AuthorityDependency, type AuthorityOptions } from '../../server/lifecycle/key-deadline.js';
import { batchLimit } from '../../server/lifecycle/retention.js';

type CleanupJob=Awaited<ReturnType<PgRetentionRepository['claimCleanup']>>[number];
export type CleanupReceipt=Readonly<{id:string;opaque_ref:string;kind:string;nonce:string;deleted:true;observed_at:string;proof:string}>;
export interface PhysicalCleanupBackend extends AuthorityDependency {
 // Idempotent by job.id and exact kind/ref. Handles all versions/copies covered
 // by that asset; NOT implemented by unlink or by SQL queue acknowledgement.
 remove(job:CleanupJob,nonce:string):Promise<CleanupReceipt>;
 verify(receipt:CleanupReceipt,job:CleanupJob,nonce:string):Promise<boolean>;
}
const unavailable=async():Promise<never>=>{throw new Error('PHYSICAL_CLEANUP_UNAVAILABLE');};
export const unavailablePhysicalCleanupBackend:PhysicalCleanupBackend=Object.freeze({evidence:'UNAVAILABLE',readiness:unavailable,remove:unavailable,verify:unavailable});
export async function runPhysicalCleanupBatch(repository:Pick<PgRetentionRepository,'claimCleanup'|'finishCleanup'> & Partial<Pick<PgRetentionRepository,'authorizeObjectCleanup'>>,
 backend:PhysicalCleanupBackend=unavailablePhysicalCleanupBackend,limit=100,options:AuthorityOptions={}) {
 batchLimit(limit);await requireAuthorityDependency(backend,options);
 const jobs=await repository.claimCleanup(limit);let completed=0,failed=0;
 for(const job of jobs) {
  try {
   if(job.kind==='OBJECT') {
    if(!repository.authorizeObjectCleanup || await repository.authorizeObjectCleanup(job)!==job.opaque_ref) throw new Error('INVALID_CLEANUP_AUTHORIZATION');
   }
   const nonce=randomUUID();const receipt=await backend.remove(job,nonce);
   if(receipt.id!==job.id || receipt.kind!==job.kind || receipt.opaque_ref!==job.opaque_ref || receipt.nonce!==nonce || receipt.deleted!==true || typeof receipt.proof!=='string' || !receipt.proof || (await backend.verify(receipt,job,nonce))!==true) throw new Error('INVALID_CLEANUP_RECEIPT');
   const now=deadlineMicros(authorityNow(options)),observed=deadlineMicros(receipt.observed_at);
   if(observed>now || now-observed>30_000_000n) throw new Error('INVALID_CLEANUP_RECEIPT');
   await repository.finishCleanup(job,true);completed++;
  } catch(error) {
   // Lost ACK recovery is idempotent same-job redelivery after SQL lease expiry.
   // Never infer physical deletion from expiry or include transport errors/PII.
   await repository.finishCleanup(job,false,error instanceof Error && ['INVALID_CLEANUP_RECEIPT','INVALID_CLEANUP_AUTHORIZATION'].includes(error.message)?'INVARIANT_FAILURE':'TRANSIENT');failed++;
  }
 }
 return {claimed:jobs.length,completed,failed,evidence:backend.evidence};
}
// SQL owns current-clock eligibility and atomically removes bounded ciphertext +
// queues physical cleanup. This is bookkeeping, never key-destruction evidence.
export async function runRetentionPurgeBatch(repository:Pick<PgRetentionRepository,'due'|'purge'|'abandonStaging'>,deletion:Pick<DeletionRepository,'read'>,limit=100) {
 batchLimit(limit);const due=await repository.due(limit);let removed=0,done=0;
 for(const row of due) {
  const checkpoint=await deletion.read(row.subject_id);
  if(checkpoint.run_id!==row.run_id || checkpoint.fence!==row.fence || checkpoint.checkpoint_version!==row.checkpoint_version) throw new Error('STALE_DELETION_CHECKPOINT');
  if(checkpoint.failure_status!==null) {
   const result=await repository.abandonStaging(checkpoint,limit);removed+=result.removed;
  } else {
   const result=await repository.purge(checkpoint,limit);removed+=result.removed;if(result.done)done++;
  }
 }
 return {subjects:due.length,removed,done,evidence:'SOFTWARE_BOOKKEEPING_ONLY' as const};
}
