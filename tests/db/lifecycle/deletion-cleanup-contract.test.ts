import { expect, test, vi } from 'vitest';
import { PgDeletionRepository, PgRetentionRepository } from '../../../src/server/lifecycle/projection';
import { DeletionService } from '../../../src/server/lifecycle/service';
import { deletionRuntimeFixture } from './deletion-runtime-fixture';
vi.mock('server-only',()=>({}));
test('photo queue uses opaque handle, fenced claim/ack is bounded and cannot be acknowledged by stale worker',async()=>{
 const f=await deletionRuntimeFixture({photos:true});
 try {
  await f.pool.query('SELECT request_deletion_v1($1,$2)',[f.ids.seller,f.sid]);await f.pool.query('SELECT deletion_acquire_v1($1)',[f.ids.seller]);
  const repo=new PgDeletionRepository(f.pool,{async seal(){return {encrypted_payload:Buffer.from([1]),key_ref:'NON_SECURITY_TEST_DOUBLE'};}});const service=new DeletionService(repo);let d=await repo.read(f.ids.seller);
  for(let n=0;n<40 && d.phase!=='RECONCILING';n++) d=await service.step(d,1);
  const raw=(await f.db.c.query('SELECT opaque_ref FROM "PhysicalCleanupQueue"')).rows;
  expect(raw).toEqual([{opaque_ref:f.photo}]);expect(JSON.stringify(raw)).not.toContain(f.ids.seller);
  await f.db.c.query(`INSERT INTO "${f.db.schema}_guard".command VALUES($1,'RetentionSweep.v1','SUBJECT_EFFECT',1)`,[f.role]);
  const jobs=(await f.pool.query('SELECT retention_claim_cleanup_v1(1) jobs')).rows[0].jobs;
  expect(jobs).toHaveLength(1);const job=jobs[0];
  await expect(f.pool.query('SELECT retention_finish_cleanup_v1($1,$2,$3,true,NULL)',[job.id,job.run_id,String(BigInt(job.fence)+1n)])).rejects.toThrow('STALE_CLEANUP_FENCE');
  await f.pool.query('SELECT retention_finish_cleanup_v1($1,$2,$3,true,NULL)',[job.id,job.run_id,job.fence]);
  expect((await f.db.c.query('SELECT state FROM "PhysicalCleanupQueue"')).rows).toEqual([{state:'DONE'}]);
 } finally {await f.close();}
});
test('expired fifth cleanup claim quarantines without returning an executable job or lease',async()=>{
 const f=await deletionRuntimeFixture({photos:true});
 try {
  await f.pool.query('SELECT request_deletion_v1($1,$2)',[f.ids.seller,f.sid]);await f.pool.query('SELECT deletion_acquire_v1($1)',[f.ids.seller]);
  // Synthetic envelope is NON-SECURITY orchestration evidence only.
  const repo=new PgDeletionRepository(f.pool,{async seal(){return {encrypted_payload:Buffer.from([1]),key_ref:'NON_SECURITY_TEST_DOUBLE'};}});const service=new DeletionService(repo);let d=await repo.read(f.ids.seller);
  for(let n=0;n<40 && d.phase!=='RECONCILING';n++) d=await service.step(d,1);
  await f.db.c.query(`INSERT INTO "${f.db.schema}_guard".command VALUES($1,'RetentionSweep.v1','SUBJECT_EFFECT',1)`,[f.role]);
  const retention=new PgRetentionRepository(f.pool);
  let fifth:Awaited<ReturnType<typeof retention.claimCleanup>>[number]|undefined;
  for(let attempt=1;attempt<=5;attempt++) {
   const jobs=await retention.claimCleanup(1);expect(jobs).toHaveLength(1);
   const job=jobs[0]!;expect(job.attempts).toBe(attempt);expect(job.fence).toBe(String(attempt));
   if(fifth) {expect(job.run_id).not.toBe(fifth.run_id);await expect(retention.finishCleanup(fifth,true)).rejects.toThrow('STALE_CLEANUP_FENCE');}
   fifth=job;
   expect(await retention.claimCleanup(1)).toEqual([]);
   // Migrator-only lease clock advancement; runtime never receives raw DML rights.
   await f.db.c.query('ALTER TABLE "PhysicalCleanupQueue" DISABLE TRIGGER guard_admit');
   await f.db.c.query('UPDATE "PhysicalCleanupQueue" SET lease_until=clock_timestamp()-interval \'1 second\'');
   await f.db.c.query('ALTER TABLE "PhysicalCleanupQueue" ENABLE TRIGGER guard_admit');
  }
  expect(await retention.claimCleanup(1)).toEqual([]);
  expect((await f.db.c.query('SELECT state,attempts,run_id,lease_until,fence::text FROM "PhysicalCleanupQueue"')).rows).toEqual([{state:'QUARANTINED',attempts:5,run_id:null,lease_until:null,fence:'5'}]);
  await expect(retention.finishCleanup(fifth!,true)).rejects.toThrow('STALE_CLEANUP_FENCE');
  expect(await retention.claimCleanup(1)).toEqual([]);
  for(const sql of ['SELECT * FROM "PhysicalCleanupQueue"','UPDATE "PhysicalCleanupQueue" SET attempts=0']) await expect(f.pool.query(sql)).rejects.toMatchObject({code:'42501'});
 } finally {await f.close();}
});
