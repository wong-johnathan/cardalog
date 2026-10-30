import { expect, test, vi } from 'vitest';
import { runDeletionProjectionStep } from '../../../src/worker/deletion/projection';
import { deletionRuntimeFixture } from './deletion-runtime-fixture';
vi.mock('server-only',()=>({}));
test('production bounded worker disables once then quarantines unavailable envelope without moving clock',async()=>{
 const f=await deletionRuntimeFixture();
 try {
  await f.pool.query('SELECT request_deletion_v1($1,$2)',[f.ids.seller,f.sid]);
  const first=await runDeletionProjectionStep(f.pool,f.ids.seller);
  expect(first.outcome).toBe('PROGRESSED');expect(first.checkpoint.phase).toBe('ACCESS_DISABLED');
  const second=await runDeletionProjectionStep(f.pool,f.ids.seller,{expected:first.checkpoint});
  expect(second.outcome).toBe('QUARANTINED');expect(second.checkpoint.failure_status).toBe('QUARANTINED');
  expect((await f.db.c.query('SELECT effective_deleted_at,purge_at,last_error FROM "DeletionRecord"')).rows).toEqual([{effective_deleted_at:null,purge_at:null,last_error:'AUTHORITY_UNAVAILABLE'}]);
 } finally {await f.close();}
});
