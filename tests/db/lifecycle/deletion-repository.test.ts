import { expect, test, vi } from 'vitest';
import { PgDeletionRepository } from '../../../src/server/lifecycle/projection';
import { DeletionService } from '../../../src/server/lifecycle/service';
import { deletionRuntimeFixture } from './deletion-runtime-fixture';
vi.mock('server-only',()=>({}));
// These bytes are deliberately NON-SECURITY, not an encryption implementation.
const envelope={async seal(){return {encrypted_payload:Buffer.from([1]),key_ref:'NON_SECURITY_TEST_DOUBLE'};}};
test('unfinished disable-cleanup capability blocks deletion without starting the clock',async()=>{
 const f=await deletionRuntimeFixture();
 try {
  await f.pool.query('SELECT request_deletion_v1($1,$2)',[f.ids.seller,f.sid]);await f.pool.query('SELECT deletion_acquire_v1($1)',[f.ids.seller]);
  await f.db.c.query(`INSERT INTO "${f.db.schema}_guard".command VALUES($1,'DueDisabledCleanup.v1','DISABLE_CLEANUP',1)`,[f.role]);
  const repo=new PgDeletionRepository(f.pool,envelope);const d=await repo.read(f.ids.seller);
  await expect(new DeletionService(repo).step(d)).rejects.toThrow('DELETION_PENDING');
  expect(await repo.read(f.ids.seller)).toEqual(d);
 } finally {await f.close();}
});
test('restricted LOGIN executes closed repository, cannot read raw compartments or mutate projection directly',async()=>{
 const f=await deletionRuntimeFixture();
 try {
  const repo=new PgDeletionRepository(f.pool,envelope);
  await f.pool.query('SELECT request_deletion_v1($1,$2)',[f.ids.seller,f.sid]);
  await f.pool.query('SELECT * FROM claim_subject_v1($1,60)',[f.ids.seller]);
  const service=new DeletionService(repo);
  let d=await repo.read(f.ids.seller);
  for(let n=0;n<30 && d.phase!=='RECONCILING';n++) d=await service.step(d,1);
  expect(d.phase).toBe('RECONCILING');
  await expect(service.step(d)).rejects.toThrow('DELETION_FINALIZATION_UNAVAILABLE');
  for(const table of ['RetainedEvidence','DeletionEnvelope','ReadableRetainedEvidence']) await expect(f.pool.query(`SELECT * FROM "${table}"`)).rejects.toThrow('permission denied');
  await expect(f.pool.query('DELETE FROM "CounterpartBusiness"')).rejects.toThrow('permission denied');
  await expect(f.pool.query('SELECT deletion_write_v1(\'Lot\',NULL,NULL)')).rejects.toThrow('permission denied');
  expect((await f.db.c.query('SELECT effective_deleted_at,purge_at FROM "DeletionRecord"')).rows).toEqual([{effective_deleted_at:null,purge_at:null}]);
  const finalizer=new DeletionService(repo,{async prepare(p){expect(p.key_refs).toEqual(['NON_SECURITY_TEST_DOUBLE']);}});
  const completed=await finalizer.step(d);
  expect(completed.phase).toBe('DELETED_COMPLETE');
  expect(await finalizer.step(completed)).toEqual(completed);
  expect((await repo.recoverFinalization(f.ids.seller,completed.finalization_event_id!)).outcome).toBe('COMMITTED');
 } finally {await f.close();}
});
test('default unavailable envelope refuses destructive compaction without advancing checkpoint',async()=>{
 const f=await deletionRuntimeFixture();
 try {
  await f.pool.query('SELECT request_deletion_v1($1,$2)',[f.ids.seller,f.sid]);await f.pool.query('SELECT * FROM claim_subject_v1($1,60)',[f.ids.seller]);
  const repo=new PgDeletionRepository(f.pool);const service=new DeletionService(repo);const d=await service.step(await repo.read(f.ids.seller));
  await expect(service.step(d)).rejects.toThrow('DELETION_ENVELOPE_UNAVAILABLE');
  expect(await repo.read(f.ids.seller)).toEqual(d);
  expect((await f.db.c.query('SELECT count(*)::int n FROM "Transfer"')).rows[0].n).toBe(1);
 } finally {await f.close();}
});
