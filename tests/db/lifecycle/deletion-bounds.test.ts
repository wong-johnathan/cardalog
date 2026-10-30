import { randomUUID } from 'node:crypto';
import { expect,test,vi } from 'vitest';
import { seed } from '../schema/fixtures';
import { completionFixture } from '../schema/completion-fixture';
import { deletionRuntimeFixture } from './deletion-runtime-fixture';
import { PgDeletionRepository } from '../../../src/server/lifecycle/projection';
import { DeletionService } from '../../../src/server/lifecycle/service';
import { runDeletionProjectionStep } from '../../../src/worker/deletion/projection';
vi.mock('server-only',()=>({}));
const envelope={async seal(){return {encrypted_payload:Buffer.from([1]),key_ref:'NON_SECURITY_TEST_DOUBLE'};}};
type Fixture=Awaited<ReturnType<typeof deletionRuntimeFixture>>;
async function addTerminal(db:Fixture['db'],ids:Fixture['ids'],name:string) {
 const more=await seed(db.c,{seller:ids.seller,principal:ids.principal,name});const effect=randomUUID();
 await db.c.query('BEGIN');
 await db.c.query(`INSERT INTO "MutationReceipt"(id,principal_id,command,client_key,payload_hash,resource_kind,resource_id,result_version,outcome) VALUES($1::uuid,$2,'CompleteFixture.v1',$1::text,$3,'Reservation',$4,1,'COMPLETED')`,[effect,ids.principal,'b'.repeat(64),more.reservation]);
 await completionFixture(db.c,more,undefined,effect);await db.c.query('COMMIT');return more;
}
async function start(f:Fixture) {
 await f.pool.query('SELECT request_deletion_v1($1,$2)',[f.ids.seller,f.sid]);await f.pool.query('SELECT deletion_acquire_v1($1)',[f.ids.seller]);
 const repo=new PgDeletionRepository(f.pool,envelope);return {repo,d:await repo.disable(await repo.read(f.ids.seller))};
}
async function finishProjection(repo:PgDeletionRepository,d:Awaited<ReturnType<PgDeletionRepository['read']>>) {
 // Cleanup intentionally removes at most1 row from1 fixed category per call.
 //101 roots leave303 owned lot/listing/stock rows, not40 steps.
 for(let i=0;i<400&&d.phase!=='RECONCILING';i++) d=await repo.project(d,100);
 expect(d.phase).toBe('RECONCILING');return d;
}
test('101 terminal aggregates resume across rollback, committed lost ACK and fresh repository, then finalize exactly once',async()=>{
 const f=await deletionRuntimeFixture({afterCompletion:async(db,ids)=>{for(let i=1;i<101;i++)await addTerminal(db,ids,`bounded-${i}`);}});
 try {
  const {repo,d}=await start(f);
  const facts=(await f.pool.query('SELECT deletion_evidence_v1($1,$2,$3,$4,100) evidence',[d.subject_id,d.run_id,d.fence,d.checkpoint_version])).rows[0].evidence;
  expect(facts).toHaveLength(100);
  const env=facts.map((v:{digest:string})=>({digest:v.digest,opaque_evidence_id:randomUUID(),key_ref:'NON_SECURITY_TEST_DOUBLE',ciphertext:'01'}));
  const c=await f.pool.connect();try {await c.query('BEGIN');await c.query('SELECT deletion_project_v1($1,$2,$3,$4,100,$5)',[d.subject_id,d.run_id,d.fence,d.checkpoint_version,JSON.stringify(env)]);await c.query('ROLLBACK');}finally{c.release();}
  expect(await repo.read(d.subject_id)).toEqual(d);expect((await f.db.c.query('SELECT count(*)::int n FROM "Transfer"')).rows[0].n).toBe(101);
  class LostAck extends PgDeletionRepository {override async project(...a:Parameters<PgDeletionRepository['project']>):ReturnType<PgDeletionRepository['project']>{await super.project(...a);throw new Error('INJECTED_POST_COMMIT_LOSS');}}
  await expect(new LostAck(f.pool,envelope).project(d,100)).rejects.toThrow('INJECTED_POST_COMMIT_LOSS');
  const recovered=await new PgDeletionRepository(f.pool,envelope).read(d.subject_id);
  expect(BigInt(recovered.checkpoint_version)).toBe(BigInt(d.checkpoint_version)+1n);expect(recovered.cursor).not.toBeNull();
  expect((await f.db.c.query('SELECT count(*)::int n FROM "DeletionEnvelope"')).rows[0].n).toBe(100);
  expect((await f.db.c.query('SELECT count(*)::int n FROM "Transfer"')).rows[0].n).toBe(1);
  await expect(repo.project(d,100)).rejects.toThrow('FORBIDDEN');
  const last=await repo.project(recovered,100);expect(last.cursor).not.toBe(recovered.cursor);
  const ready=await finishProjection(repo,last);let preparations=0;
  const service=new DeletionService(repo,{async prepare(){preparations++;}});const completed=await service.step(ready);
  expect(completed.phase).toBe('DELETED_COMPLETE');expect(await service.step(completed)).toEqual(completed);expect(preparations).toBe(1);
  expect((await f.db.c.query('SELECT count(*)::int n FROM "RetainedEvidence" WHERE purge_at=(SELECT purge_at FROM "DeletionRecord" WHERE subject_id=$1)',[d.subject_id])).rows[0].n).toBe(101);
  expect((await f.db.c.query('SELECT count(*)::int n FROM "FinalizationJournalEvent"')).rows[0].n).toBe(1);
 }finally{await f.close();}
},120000);

test('dependent extraction admits exactly1000;1001 quarantines before sealing, requires separately authorized CAS replay with smaller batch',async()=>{
 let second:string='';
 const f=await deletionRuntimeFixture({afterCompletion:async(db,ids)=>{
  second=(await addTerminal(db,ids,'second-root')).reservation;
  // Each terminal bundle contributes5 dependent rows; add991 ->1001 for2 roots.
  await db.c.query(`INSERT INTO "Outbox"(id,event_type,payload,effect_type,effect_id,event_ordinal,status,attempts) SELECT gen_random_uuid(),'Synthetic','{}','Reservation',$1,n,'PENDING',0 FROM generate_series(1,991)n`,[ids.reservation]);
 }});
 try {
  const {repo,d}=await start(f);let seals=0;
  const counted={async seal(){seals++;return envelope.seal();}};
  const poisoned=await runDeletionProjectionStep(f.pool,d.subject_id,{expected:d,envelope:counted,maxAggregates:2});
  expect(poisoned.outcome).toBe('QUARANTINED');expect(seals).toBe(0);
  expect((await f.db.c.query('SELECT count(*)::int n FROM "Transfer"')).rows[0].n).toBe(2);
  expect(poisoned.checkpoint.cursor).toBeNull();expect(poisoned.checkpoint.effective_deleted_at).toBeNull();
  const p=poisoned.checkpoint;const args=[p.subject_id,p.run_id,p.fence,p.checkpoint_version];
  await expect(f.pool.query('SELECT deletion_replay_v1($1,$2,$3,$4)',args)).rejects.toThrow('FORBIDDEN');
  await f.db.c.query(`INSERT INTO "${f.db.schema}_guard".command VALUES($1,'DeletionReplay.v1','SUBJECT_EFFECT',1)`,[f.role]);
  await expect(f.pool.query('SELECT deletion_replay_v1($1,$2,$3,$4)',[p.subject_id,p.run_id,p.fence,String(BigInt(p.checkpoint_version)-1n)])).rejects.toThrow('STALE_DELETION_CHECKPOINT');
  await repo.replay(p);
  await expect(f.pool.query('SELECT deletion_replay_v1($1,$2,$3,$4)',args)).rejects.toThrow('STALE_DELETION_CHECKPOINT');
  await f.pool.query('SELECT deletion_acquire_v1($1)',[p.subject_id]);const resumed=await repo.read(p.subject_id);
  expect(resumed.phase).toBe(p.phase);expect(resumed.cursor).toBe(p.cursor);expect(BigInt(resumed.fence)).toBeGreaterThan(BigInt(p.fence));
  await expect(repo.project(d,1)).rejects.toThrow('FORBIDDEN');
  // max1 safely processes each bounded aggregate without deleting/truncating poison data.
  let next=await repo.project(resumed,1);next=await repo.project(next,1);
  expect((await f.db.c.query('SELECT count(*)::int n FROM "CounterpartBusiness" WHERE terminal_effect_id=ANY($1::uuid[])',[[f.ids.reservation,second]])).rows[0].n).toBe(2);
  expect(next.effective_deleted_at).toBeNull();expect(next.purge_at).toBeNull();
 }finally{await f.close();}
});

test('1000 dependent boundary succeeds without truncation',async()=>{
 const f=await deletionRuntimeFixture({afterCompletion:async(db,ids)=>{await db.c.query(`INSERT INTO "Outbox"(id,event_type,payload,effect_type,effect_id,event_ordinal,status,attempts) SELECT gen_random_uuid(),'Synthetic','{}','Reservation',$1,n,'PENDING',0 FROM generate_series(1,995)n`,[ids.reservation]);}});
 try {const {repo,d}=await start(f);const next=await repo.project(d,1);expect(next.phase).toBe('PROJECTING');expect((await f.db.c.query('SELECT count(*)::int n FROM "Outbox"')).rows[0].n).toBe(0);}finally{await f.close();}
});

for(const staged of [999,1000,1001])test(`bounded finalization capacity: ${staged} existing envelopes before1 root`,async()=>{
 const f=await deletionRuntimeFixture({afterCompletion:async(db,ids)=>{
  const sid=(await db.c.query('SELECT id FROM "Session" WHERE user_id=$1',[ids.seller])).rows[0].id;
  await db.c.query('SELECT request_deletion_v1($1,$2)',[ids.seller,sid]);
  await db.c.query(`INSERT INTO "DeletionEnvelope"(subject_id,phase,opaque_evidence_id,encrypted_payload,key_ref,schema_version,created_at) SELECT $1,'PROJECTING',gen_random_uuid(),decode('01','hex'),'NON_SECURITY_TEST_DOUBLE',1,clock_timestamp() FROM generate_series(1,$2)`,[ids.seller,staged]);
 }});
 try {
  // The synthetic preexisting record predates LOGIN registration; explicitly
  // provision its subject capability, never infer it from an existing request.
  await f.db.c.query(`INSERT INTO "${f.db.schema}_jobs".subject_capability(login,subject_id) VALUES($1,$2)`,[f.role,f.ids.seller]);
  const {repo,d}=await start(f);
  if(staged>=1000) {
   await expect(repo.project(d,1)).rejects.toThrow('DELETION_FINALIZATION_CAPACITY');
   expect(await repo.read(d.subject_id)).toEqual(d);expect((await f.db.c.query('SELECT count(*)::int n FROM "Transfer"')).rows[0].n).toBe(1);
  } else {
   const next=await repo.project(d,1),ready=await finishProjection(repo,next);
   const started=performance.now();const completed=await new DeletionService(repo,{async prepare(){}}).step(ready);
   console.info('NON_SECURITY bounded finalization entries=1000 ciphertext_bytes=1000 duration_ms='+Math.round(performance.now()-started));
   expect(completed.phase).toBe('DELETED_COMPLETE');
   expect((await f.db.c.query('SELECT count(*)::int n FROM "RetainedEvidence"')).rows[0].n).toBe(1000);
   expect((await f.db.c.query('SELECT count(*)::int n FROM "DeletionEnvelope"')).rows[0].n).toBe(0);
  }
 }finally{await f.close();}
},120000);

test('poison replay cannot reset cumulative max5 attempts or replay unavailable authority',async()=>{
 const f=await deletionRuntimeFixture();
 try {
  const {repo,d}=await start(f);let current=d;
  await f.db.c.query(`INSERT INTO "${f.db.schema}_guard".command VALUES($1,'DeletionReplay.v1','SUBJECT_EFFECT',1)`,[f.role]);
  for(let i=1;i<=5;i++) {
   const result=await runDeletionProjectionStep(f.pool,d.subject_id,{expected:current,envelope:{async seal(){throw new Error('SYNTHETIC_POISON');}}});
   expect(result.outcome).toBe('QUARANTINED');expect((await f.db.c.query('SELECT attempts FROM "DeletionRecord"')).rows[0].attempts).toBe(i);
   if(i===5) {await expect(repo.replay(result.checkpoint)).rejects.toThrow('STALE_DELETION_CHECKPOINT');break;}
   await repo.replay(result.checkpoint);await f.pool.query('SELECT deletion_acquire_v1($1)',[d.subject_id]);current=await repo.read(d.subject_id);
  }
  expect((await f.db.c.query('SELECT count(*)::int n FROM "Transfer"')).rows[0].n).toBe(1);expect((await repo.read(d.subject_id)).purge_at).toBeNull();
 }finally{await f.close();}
 const other=await deletionRuntimeFixture();
 try {
  const {repo,d}=await start(other);const result=await runDeletionProjectionStep(other.pool,d.subject_id,{expected:d});
  await other.db.c.query(`INSERT INTO "${other.db.schema}_guard".command VALUES($1,'DeletionReplay.v1','SUBJECT_EFFECT',1)`,[other.role]);
  await expect(repo.replay(result.checkpoint)).rejects.toThrow('STALE_DELETION_CHECKPOINT');
 }finally{await other.close();}
});

test('ciphertext byte capacity is checked before source removal, not silently truncated',async()=>{
 const f=await deletionRuntimeFixture({afterCompletion:async(db,ids)=>{
  const sid=(await db.c.query('SELECT id FROM "Session" WHERE user_id=$1',[ids.seller])).rows[0].id;await db.c.query('SELECT request_deletion_v1($1,$2)',[ids.seller,sid]);
  await db.c.query(`INSERT INTO "DeletionEnvelope"(subject_id,phase,opaque_evidence_id,encrypted_payload,key_ref,schema_version,created_at) SELECT $1,'PROJECTING',gen_random_uuid(),decode(repeat('01',1048576),'hex'),'NON_SECURITY_TEST_DOUBLE',1,clock_timestamp() FROM generate_series(1,16)`,[ids.seller]);
 }});
 try {
  await f.db.c.query(`INSERT INTO "${f.db.schema}_jobs".subject_capability(login,subject_id) VALUES($1,$2)`,[f.role,f.ids.seller]);
  const {repo,d}=await start(f);await expect(repo.project(d,1)).rejects.toThrow('DELETION_FINALIZATION_CAPACITY');
  expect(await repo.read(d.subject_id)).toEqual(d);expect((await f.db.c.query('SELECT count(*)::int n FROM "Transfer"')).rows[0].n).toBe(1);
 }finally{await f.close();}
});
