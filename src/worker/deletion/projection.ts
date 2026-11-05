import 'server-only';
import type pg from 'pg';
import { PgDeletionRepository, type DeletionEnvelopeWriter } from '../../server/lifecycle/projection.js';
import { DeletionService, type DeletionCheckpoint } from '../../server/lifecycle/service.js';
import { requireDeadlineAuthority } from '../../server/lifecycle/key-deadline.js';
export type DeletionWorkerResult=Readonly<{outcome:'PROGRESSED'|'PENDING'|'STALE'|'RETRY_SCHEDULED'|'QUARANTINED';checkpoint:DeletionCheckpoint}>;
// Exactly one leased step. No timers, unbounded poll/retry loop, public worker
// endpoint, provider registry or fabricated production encryption/authority.
export async function runDeletionProjectionStep(pool:pg.Pool,subject:string,options:{expected?:DeletionCheckpoint;maxAggregates?:number;envelope?:DeletionEnvelopeWriter}={}):Promise<DeletionWorkerResult> {
 const repo=options.envelope?new PgDeletionRepository(pool,options.envelope):new PgDeletionRepository(pool);
 if(options.expected) {
  if(options.expected.subject_id!==subject) throw new Error('STALE_DELETION_CHECKPOINT');
  await pool.query('SELECT renew_subject_v1($1::uuid,$2::uuid,$3::bigint,60)',[subject,options.expected.run_id,options.expected.fence]);
 } else await pool.query('SELECT deletion_acquire_v1($1::uuid)',[subject]);
 const expected=options.expected??await repo.read(subject);
 try {
  if(expected.phase==='RECONCILING') await requireDeadlineAuthority();
  const checkpoint=await new DeletionService(repo).step(expected,options.maxAggregates??100);
  return {outcome:'PROGRESSED',checkpoint};
 } catch(error) {
  const current=await repo.read(subject);
  if(current.failure_status) return {outcome:'QUARANTINED',checkpoint:current};
  if(current.run_id!==expected.run_id || current.fence!==expected.fence) return {outcome:'STALE',checkpoint:current};
  // A batch COMMIT may have succeeded and lost its ACK. Never repeat writes or
  // count a failure after observing its atomically committed checkpoint.
  if(current.checkpoint_version!==expected.checkpoint_version) return {outcome:'PROGRESSED',checkpoint:current};
  const message=error instanceof Error?error.message:'';
  if(message==='DELETION_PENDING') return {outcome:'PENDING',checkpoint:current};
  const sqlCode=typeof error==='object' && error!==null && 'code' in error?String(error.code):'';
  const safeCode=message.endsWith('_UNAVAILABLE')?'AUTHORITY_UNAVAILABLE':['40001','40P01','08006','08003','57P01'].includes(sqlCode)?'TRANSIENT':'INVARIANT_FAILURE';
  await pool.query('SELECT deletion_failure_v1($1::uuid,$2::uuid,$3::bigint,$4::bigint,$5::text)',[subject,expected.run_id,expected.fence,expected.checkpoint_version,safeCode]);
  const checkpoint=await repo.read(subject);
  return {outcome:checkpoint.failure_status?'QUARANTINED':'RETRY_SCHEDULED',checkpoint};
 }
}
