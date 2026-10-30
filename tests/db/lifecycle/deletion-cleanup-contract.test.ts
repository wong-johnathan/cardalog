import { expect, test, vi } from 'vitest';
import { PgDeletionRepository } from '../../../src/server/lifecycle/projection';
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
