import 'server-only';
import { randomUUID } from 'node:crypto';
import type { PgRetentionRepository } from '../../server/lifecycle/projection.js';
import type { DeletionRepository } from '../../server/lifecycle/service.js';
import { requireAuthorityDependency, authorityNow, deadlineMicros, type AuthorityDependency, type AuthorityOptions } from '../../server/lifecycle/key-deadline.js';
import { batchLimit } from '../../server/lifecycle/retention.js';
import { PendingCleanupFailure,parseObjectCleanupAuthorization,requirePendingBackend,validateCompleteAbsence,validateWriterClosure } from './pending-cleanup.js';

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
type CleanupRepository=Pick<PgRetentionRepository,'finishCleanup'> & Partial<Pick<PgRetentionRepository,'authorizeObjectCleanupV2'|'finishPendingUploadCleanup'>>;
function fresh(observedAt:string,options:AuthorityOptions) {
 let now:bigint,observed:bigint;
 try {now=deadlineMicros(authorityNow(options));observed=deadlineMicros(observedAt);} catch {throw new PendingCleanupFailure('INVARIANT_FAILURE','INVALID_CLEANUP_EVIDENCE');}
 if(observed>now||now-observed>30_000_000n) throw new PendingCleanupFailure('INVARIANT_FAILURE','INVALID_CLEANUP_EVIDENCE');
}
async function authorize(repository:CleanupRepository,job:CleanupJob) {
 if(!repository.authorizeObjectCleanupV2) throw new PendingCleanupFailure('INVARIANT_FAILURE','INVALID_CLEANUP_AUTHORIZATION');
 const authorization=parseObjectCleanupAuthorization(await repository.authorizeObjectCleanupV2(job));
 if(authorization.opaque_ref!==job.opaque_ref) throw new PendingCleanupFailure('INVARIANT_FAILURE','INVALID_CLEANUP_AUTHORIZATION');
 return authorization;
}
async function reauthorize(repository:CleanupRepository,job:CleanupJob,expected:Awaited<ReturnType<typeof authorize>>) {
 const current=await authorize(repository,job);
 if(current.cleanup_class!==expected.cleanup_class||current.not_before!==expected.not_before) throw new PendingCleanupFailure('INVARIANT_FAILURE','INVALID_CLEANUP_AUTHORIZATION');
}
async function runPhysicalCleanupJobs(repository:CleanupRepository,
 backend:PhysicalCleanupBackend,jobs:readonly CleanupJob[],options:AuthorityOptions) {
 let completed=0,failed=0;
 for(const job of jobs) {
  try {
   const authorization=job.kind==='OBJECT'?await authorize(repository,job):null;
   if(authorization?.cleanup_class==='PENDING_UPLOAD') {
    if(!repository.finishPendingUploadCleanup) throw new PendingCleanupFailure('UNAVAILABLE','PENDING_CLEANUP_UNAVAILABLE');
    const pending=requirePendingBackend(backend);const closureNonce=randomUUID();
    const closure=validateWriterClosure(await pending.closeWriters(job,closureNonce),job,closureNonce);
    fresh(closure.closed_at,options);
    if(await pending.verifyWritersClosed(closure,job,closureNonce)!==true) throw new PendingCleanupFailure('UNAVAILABLE','WRITER_CLOSURE_UNVERIFIED');
    fresh(closure.closed_at,options);
    await reauthorize(repository,job,authorization);
    fresh(closure.closed_at,options);
    const nonce=randomUUID();let deleteAuthorizations=0;
    const receipt=validateCompleteAbsence(await pending.removePending(job,nonce,closure,async()=>{await reauthorize(repository,job,authorization);deleteAuthorizations++;}),job,nonce,closure);
    if(deleteAuthorizations<1) throw new PendingCleanupFailure('INVARIANT_FAILURE','DELETE_REAUTHORIZATION_MISSING');
    fresh(receipt.observed_at,options);
    if(await pending.verifyCompleteAbsence(receipt,job,nonce,closure)!==true) throw new PendingCleanupFailure('UNAVAILABLE','COMPLETE_ABSENCE_UNVERIFIED');
    fresh(receipt.observed_at,options);
    await reauthorize(repository,job,authorization);
    fresh(receipt.observed_at,options);
    await repository.finishPendingUploadCleanup(job);completed++;continue;
   }
   const nonce=randomUUID();const receipt=await backend.remove(job,nonce);
   if(receipt.id!==job.id || receipt.kind!==job.kind || receipt.opaque_ref!==job.opaque_ref || receipt.nonce!==nonce || receipt.deleted!==true || typeof receipt.proof!=='string' || !receipt.proof || (await backend.verify(receipt,job,nonce))!==true) throw new Error('INVALID_CLEANUP_RECEIPT');
   const now=deadlineMicros(authorityNow(options)),observed=deadlineMicros(receipt.observed_at);
   if(observed>now || now-observed>30_000_000n) throw new Error('INVALID_CLEANUP_RECEIPT');
   await repository.finishCleanup(job,true);completed++;
  } catch(error) {
   const code=error instanceof PendingCleanupFailure?error.classification:error instanceof Error&&['INVALID_CLEANUP_RECEIPT','INVALID_CLEANUP_AUTHORIZATION'].includes(error.message)?'INVARIANT_FAILURE':'TRANSIENT';
   await repository.finishCleanup(job,false,code);failed++;
  }
 }
 return {claimed:jobs.length,completed,failed,evidence:backend.evidence};
}
export async function runPhysicalCleanupBatch(repository:Pick<PgRetentionRepository,'claimCleanup'|'finishCleanup'> & Partial<Pick<PgRetentionRepository,'authorizeObjectCleanupV2'|'finishPendingUploadCleanup'>>,
 backend:PhysicalCleanupBackend=unavailablePhysicalCleanupBackend,limit=100,options:AuthorityOptions={}) {
 batchLimit(limit);await requireAuthorityDependency(backend,options);
 const jobs=await repository.claimCleanup(limit);
 return runPhysicalCleanupJobs(repository,backend,jobs,options);
}
export async function runPhysicalCleanupReplay(repository:Pick<PgRetentionRepository,'replayObjectCleanup'|'authorizeObjectCleanupV2'|'finishPendingUploadCleanup'|'finishCleanup'>,
 backend:PhysicalCleanupBackend,input:Parameters<PgRetentionRepository['replayObjectCleanup']>[0],options:AuthorityOptions={}) {
 await requireAuthorityDependency(backend,options);
 const job=await repository.replayObjectCleanup(input);
 return runPhysicalCleanupJobs(repository,backend,[job],options);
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
