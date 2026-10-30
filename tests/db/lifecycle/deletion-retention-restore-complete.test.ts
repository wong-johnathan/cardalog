import {expect,test,vi} from 'vitest';
import {PgDeletionRepository,PgRetentionRepository} from '../../../src/server/lifecycle/projection';
import {DeletionService} from '../../../src/server/lifecycle/service';
import {deletionRuntimeFixture} from './deletion-runtime-fixture';
vi.mock('server-only',()=>({}));
// NON-SECURITY ciphertext/authority fixture: this tests the SQL restore ledger,
// not current external journal authentication or permission to unseal traffic.
test('restore of an already compacted completed snapshot reconciles without restamping',async()=>{
 const f=await deletionRuntimeFixture();try {
  await f.pool.query('SELECT request_deletion_v1($1,$2)',[f.ids.seller,f.sid]);await f.pool.query('SELECT deletion_acquire_v1($1)',[f.ids.seller]);
  const repo=new PgDeletionRepository(f.pool,{async seal(){return {encrypted_payload:Buffer.from([1]),key_ref:'NON_SECURITY_TEST_DOUBLE'};}});
  const svc=new DeletionService(repo,{async prepare(){}});let d=await repo.read(f.ids.seller);
  for(let n=0;n<100 && d.phase!=='DELETED_COMPLETE';n++)d=await svc.step(d,1);
  expect(d.phase).toBe('DELETED_COMPLETE');
  await f.db.c.query(`INSERT INTO "${f.db.schema}_guard".command VALUES($1,'RestoreSuppression.v1','SUBJECT_EFFECT',1)`,[f.role]);
  const retention=new PgRetentionRepository(f.pool);
  await retention.suppressRestore({subject_id:d.subject_id,event_id:d.finalization_event_id!,effective_deleted_at:d.effective_deleted_at!,purge_at:d.purge_at!},1);
  await retention.finishRestore(d);await retention.finishRestore(d);
  expect(await repo.read(d.subject_id)).toEqual(d);
  expect((await f.db.c.query('SELECT status FROM "RestoreSuppression"')).rows).toEqual([{status:'APPLIED'}]);
 }finally{await f.close();}
});
