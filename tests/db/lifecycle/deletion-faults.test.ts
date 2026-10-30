import { expect,test,vi } from 'vitest';
import { PgDeletionRepository } from '../../../src/server/lifecycle/projection';
import { DeletionService } from '../../../src/server/lifecycle/service';
import { deletionRuntimeFixture } from './deletion-runtime-fixture';
vi.mock('server-only',()=>({}));
const envelope={async seal(){return {encrypted_payload:Buffer.from([1]),key_ref:'NON_SECURITY_TEST_DOUBLE'};}};
test('lost final COMMIT acknowledgement recovers the exact microsecond event without rescheduling',async()=>{
 const f=await deletionRuntimeFixture();
 try {
  class LostAckRepository extends PgDeletionRepository {
   override async finalize(...args:Parameters<PgDeletionRepository['finalize']>):ReturnType<PgDeletionRepository['finalize']> {
    await super.finalize(...args);throw new Error('INJECTED_LOST_COMMIT_ACK');
   }
  }
  await f.pool.query('SELECT request_deletion_v1($1,$2)',[f.ids.seller,f.sid]);await f.pool.query('SELECT deletion_acquire_v1($1)',[f.ids.seller]);
  const repo=new LostAckRepository(f.pool,envelope);let prepared=0;
  const service=new DeletionService(repo,{async prepare(){prepared++;}});let d=await repo.read(f.ids.seller);
  for(let n=0;n<60 && d.phase!=='RECONCILING';n++)d=await service.step(d,1);
  const completed=await service.step(d);expect(completed.phase).toBe('DELETED_COMPLETE');expect(prepared).toBe(1);
  expect(await service.step(completed)).toEqual(completed);expect(prepared).toBe(1);
  expect((await f.db.c.query('SELECT count(*)::int n FROM "FinalizationJournalEvent"')).rows[0].n).toBe(1);
  expect((await f.db.c.query(`SELECT to_char(effective_deleted_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') effective,to_char(purge_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') purge FROM "DeletionRecord"`)).rows[0]).toEqual({effective:completed.effective_deleted_at,purge:completed.purge_at});
 } finally {await f.close();}
});
test('concurrent checkpoint contenders commit exactly once; precommit rollback and stale fence leave raw rows intact',async()=>{
 const f=await deletionRuntimeFixture();
 try {
  await f.pool.query('SELECT request_deletion_v1($1,$2)',[f.ids.seller,f.sid]);await f.pool.query('SELECT deletion_acquire_v1($1)',[f.ids.seller]);
  const repo=new PgDeletionRepository(f.pool,envelope);const service=new DeletionService(repo);const initial=await repo.read(f.ids.seller);
  const results=await Promise.allSettled([service.step(initial),service.step(initial)]);
  expect(results.filter(r=>r.status==='fulfilled')).toHaveLength(1);expect(results.filter(r=>r.status==='rejected')).toHaveLength(1);
  const d=await repo.read(f.ids.seller);
  const facts=(await f.pool.query('SELECT deletion_evidence_v1($1,$2,$3,$4,1) evidence',[d.subject_id,d.run_id,d.fence,d.checkpoint_version])).rows[0].evidence;
  const env=facts.map((v:{digest:string})=>({digest:v.digest,opaque_evidence_id:crypto.randomUUID(),key_ref:'NON_SECURITY_TEST_DOUBLE',ciphertext:'01'}));
  const c=await f.pool.connect();try {
   await c.query('BEGIN');await c.query('SELECT deletion_project_v1($1,$2,$3,$4,1,$5)',[d.subject_id,d.run_id,d.fence,d.checkpoint_version,JSON.stringify(env)]);await c.query('ROLLBACK');
  } finally {c.release();}
  expect(await repo.read(f.ids.seller)).toEqual(d);expect((await f.db.c.query('SELECT count(*)::int n FROM "Transfer"')).rows[0].n).toBe(1);
  await expect(f.pool.query('SELECT deletion_project_v1($1,$2,$3,$4,1,$5)',[d.subject_id,d.run_id,String(BigInt(d.fence)+1n),d.checkpoint_version,JSON.stringify(env)])).rejects.toThrow('STALE_DELETION_CHECKPOINT');
  await service.step(d,1);expect((await f.db.c.query('SELECT count(*)::int n FROM "Transfer"')).rows[0].n).toBe(0);
 } finally {await f.close();}
});
test('both participants later deleting removes all owner projections, raw private links and content',async()=>{
 const f=await deletionRuntimeFixture({social:true,photos:true});
 try {
  const repo=new PgDeletionRepository(f.pool,envelope);const service=new DeletionService(repo);
  for(const role of ['seller','buyer'] as const) {
   const subject=f.ids[role];await f.pool.query('SELECT request_deletion_v1($1,$2)',[subject,role==='seller'?f.sid:f.bid]);await f.pool.query('SELECT deletion_acquire_v1($1)',[subject]);let d=await repo.read(subject);
   for(let n=0;n<100 && d.phase!=='RECONCILING';n++) d=await service.step(d,1);
   expect(d.phase).toBe('RECONCILING');
  }
  for(const table of ['Session','AuthToken','UserProfile','Listing','ListingPhoto','Conversation','Message','ReadWatermark','Reservation','ReservationRevision','ReservationAllocation','Transfer','Lot','LedgerEntry','MutationReceipt','Outbox','CounterpartAcquisition','CounterpartBusiness','CounterpartConversation','CounterpartMessage','CounterpartReadWatermark']) expect((await f.db.c.query(`SELECT count(*)::int n FROM "${table}"`)).rows[0].n,table).toBe(0);
  expect((await f.db.c.query('SELECT email_norm,password_hash,google_sub FROM "User"')).rows.every(r=>Object.values(r).every(v=>v===null))).toBe(true);
 } finally {await f.close();}
});
