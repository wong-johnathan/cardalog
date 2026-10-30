import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { expect,it,vi } from "vitest";
vi.mock('server-only',()=>({}));
import { runtimeFixture } from './runtime-fixture';
import { subjectClock,subjectEntryBody,subjectError,saveSubjectClock } from './subject-clock';
import { provisionGuardOwner } from '../../../prisma/provision-guard-owner';
import { provisionJobOwner } from '../../../prisma/provision-job-owner';
import { denyClone,saveScopeDenials,scopeDenial,type ScopeDenial } from './scope-denial';
async function fixture() {
 const f=await runtimeFixture();try {
  await f.db.c.query('ALTER TABLE "User" DISABLE TRIGGER guard_admit');
  await f.db.c.query('UPDATE "User" SET disabled_at=now() WHERE id=$1',[f.ids.seller]);
  await f.db.c.query('ALTER TABLE "User" ENABLE TRIGGER guard_admit');
  await f.db.c.query('BEGIN');
  await f.db.c.query(`INSERT INTO "${f.db.schema}_guard".command VALUES($1,'SubjectInitFixture.v1','SUBJECT_INIT',1),($1,'SubjectEffectFixture.v1','SUBJECT_EFFECT',1)`,[f.role]);
  await f.db.c.query(`INSERT INTO "${f.db.schema}_jobs".subject_capability VALUES($1,$2)`,[f.role,f.ids.seller]);
  await f.db.c.query(`GRANT SELECT ON "DeletionRecord" TO "${f.role}"`);
  await f.db.c.query(`GRANT UPDATE(cursor,attempts) ON "DeletionRecord" TO "${f.role}"`);
  await f.db.c.query('COMMIT');return f;
 }catch(e){await f.db.c.query('ROLLBACK');await f.close();throw e;}
}
type Fixture=Awaited<ReturnType<typeof fixture>>;
function plan(){return {key:randomUUID(),receipt:randomUUID()};}
type Plan=ReturnType<typeof plan>;
async function init(f:Fixture,p:Plan,c=f.a,subject=f.ids.seller) {
 return c.query('SELECT enter_subject_init_v1($1,$2,$3,$4,$5)',['SubjectInitFixture.v1',subject,p.key,'e'.repeat(64),p.receipt]);
}
async function receipt(f:Fixture,p:Plan,kind:'INIT'|'EFFECT',c=f.a) {
 await c.query('SELECT prepare_subject_v1()');
 if(kind==='EFFECT') await c.query('UPDATE "DeletionRecord" SET cursor=$1,attempts=attempts+1 WHERE subject_id=$2',[p.receipt,f.ids.seller]);
 await c.query('INSERT INTO "MutationReceipt"(id,principal_id,command,client_key,payload_hash,resource_kind,resource_id,result_version,outcome) SELECT $1,id,$2,$3,$4,\'DeletionRecord\',$5,$6,$7 FROM "MutationPrincipal" WHERE service_name=\'deletion.v1\'',[p.receipt,kind==='INIT'?'SubjectInitFixture.v1':'SubjectEffectFixture.v1',p.key,'e'.repeat(64),f.ids.seller,kind==='INIT'?0:1,kind==='INIT'?'DISABLED':'CHECKPOINTED']);
}
async function bootstrap(f:Fixture) {const p=plan();await f.a.query('BEGIN');await init(f,p);await receipt(f,p,'INIT');await f.a.query('SELECT seal_subject_v1($1)',[p.receipt]);await f.a.query('COMMIT');return p;}
async function enterEffect(f:Fixture,p:Plan,run:string,fence:string,c=f.a) {return c.query('SELECT enter_subject_effect_v1($1,$2,$3,$4,$5,$6,$7)',['SubjectEffectFixture.v1',f.ids.seller,run,fence,p.key,'e'.repeat(64),p.receipt]);}

it('SUBJECT_INIT and SUBJECT_EFFECT declared receipt and checkpoint operations deny copied identity and foreign subject',async()=>{
 const f=await fixture(),evidence:ScopeDenial[]=[];try {
  // Deliberately isolate the row gate from the production column ACL (which
  // independently denies changing subject_id). No trigger/contract bypass.
  await f.db.c.query(`GRANT UPDATE(subject_id) ON "DeletionRecord" TO "${f.role}"`);
  const q=async(sql:string,args:unknown[]=[])=>f.a.query(sql,args),p=plan();
  await f.a.query('BEGIN');await init(f,p);await receipt(f,p,'INIT');
  evidence.push(await denyClone(q,'SUBJECT_INIT','MutationReceipt','id=$1::uuid',[p.receipt],{id:randomUUID()},'mutation scope denied'));
  await f.a.query('SELECT seal_subject_v1($1)',[p.receipt]);await f.a.query('COMMIT');
  const c=(await f.a.query('SELECT * FROM claim_subject_v1($1,60)',[f.ids.seller])).rows[0],e=plan();
  await f.a.query('BEGIN');await enterEffect(f,e,c.run_id,c.fence);await receipt(f,e,'EFFECT');
  expect((await f.a.query('SELECT count(*)::int n FROM "DeletionRecord" WHERE subject_id=$1',[f.ids.seller])).rows[0].n).toBe(1);
  evidence.push(await scopeDenial(q,'SUBJECT_EFFECT','DeletionRecord','UPDATE','real OLD / NEW existing foreign User','UPDATE "DeletionRecord" SET subject_id=$1 WHERE subject_id=$2',[f.ids.buyer,f.ids.seller],'subject scope denied'));
  evidence.push(await denyClone(q,'SUBJECT_EFFECT','MutationReceipt','id=$1::uuid',[e.receipt],{id:randomUUID()},'mutation scope denied'));
  await f.a.query('SELECT seal_subject_v1($1)',[e.receipt]);await f.a.query('COMMIT');expect(evidence).toHaveLength(3);
  expect((await f.a.query('SELECT attempts,cursor FROM "DeletionRecord"')).rows).toEqual([{attempts:1,cursor:e.receipt}]);
  await saveScopeDenials(f.db.schema,evidence);
 }finally{await f.a.query('ROLLBACK');await f.close();}
});

it('disabled User-first bootstrap commits only the exact default DeletionRecord with no effective deletion time',async()=>{
 const f=await fixture();try {
  await bootstrap(f);
  expect((await f.a.query('SELECT * FROM "DeletionRecord"')).rows).toEqual([{subject_id:f.ids.seller,effective_deleted_at:null,purge_at:null,phase:'DISABLED',cursor:null,attempts:0,fence:'0',run_id:null,lease_until:null,checkpoint_version:'0',reconciliation_digest:null,finalization_event_id:null,failure_status:null,last_error:null,next_attempt:null}]);
  await expect(f.a.query('SELECT * FROM claim_subject_v1($1,60)',[f.ids.buyer])).rejects.toMatchObject({code:'42501'});
 }finally{await f.close();}
});
it('subject init rejects enabled or unmapped subject and omission of finalization rolls bootstrap back',async()=>{
 const f=await fixture();try {
  await expect(init(f,plan(),f.a,f.ids.buyer)).rejects.toMatchObject({code:'42501'});
  await f.db.c.query(`INSERT INTO "${f.db.schema}_jobs".subject_capability VALUES($1,$2)`,[f.role,f.ids.buyer]);
  await expect(init(f,plan(),f.a,f.ids.buyer)).rejects.toMatchObject({code:'42501'});
  await f.a.query('BEGIN');await init(f,plan());await expect(f.a.query('COMMIT')).rejects.toMatchObject({code:'42501'});
  expect((await f.a.query('SELECT count(*)::int n FROM "DeletionRecord"')).rows[0].n).toBe(0);
  await expect(f.a.query('SELECT * FROM claim_subject_v1($1,60)',[f.ids.seller])).rejects.toMatchObject({code:'42501'});
 }finally{await f.a.query('ROLLBACK');await f.close();}
});
it('concurrent absent init holds User-first serialization; loser never creates a second subject fence',async()=>{
 const f=await fixture(),a=plan(),b=plan();let waiting:Promise<unknown>|undefined;try {
  await f.a.query('BEGIN');await init(f,a);
  await f.b.query('BEGIN');const pid=(await f.b.query('SELECT pg_backend_pid() pid')).rows[0].pid;
  waiting=init(f,b,f.b).then(()=>null,e=>e);
  let blocked=false;for(let i=0;i<100;i++){blocked=(await f.db.c.query('SELECT cardinality(pg_blocking_pids($1))>0 blocked',[pid])).rows[0].blocked;if(blocked)break;await delay(10);}expect(blocked).toBe(true);
  await receipt(f,a,'INIT');await f.a.query('SELECT seal_subject_v1($1)',[a.receipt]);await f.a.query('COMMIT');
  expect(await waiting).toMatchObject({code:'42501'});await f.b.query('ROLLBACK');
  expect((await f.a.query('SELECT count(*)::int n FROM "DeletionRecord"')).rows[0].n).toBe(1);
 }finally{await f.a.query('ROLLBACK');await f.b.query('ROLLBACK');await Promise.allSettled([waiting]);await f.close();}
});
it('subject job-only lease cannot escalate to User/domain in later statements or savepoints',async()=>{
 const f=await fixture();try {
  await bootstrap(f);await f.a.query('BEGIN');const c=(await f.a.query('SELECT * FROM claim_subject_v1($1,60)',[f.ids.seller])).rows[0];
  for(const action of [()=>init(f,plan()),()=>enterEffect(f,plan(),c.run_id,c.fence),()=>f.a.query('SELECT prepare_subject_v1()'),()=>f.a.query('SELECT enter_auth_v1($1,$2,$3,$2,$4,$5,$6,$7)',['Fixture.v1',f.ids.seller,f.session,f.ids.variant,'mixing','e'.repeat(64),randomUUID()])]) {
   await f.a.query('SAVEPOINT deny');await expect(action()).rejects.toMatchObject({code:'42501'});await f.a.query('ROLLBACK TO deny');
  }
  await f.a.query('COMMIT');
 }finally{await f.a.query('ROLLBACK');await f.close();}
});
it('subject effect and same-key recovery require the actual current held run/fence; checkpoint is once only',async()=>{
 const f=await fixture();try {
  await bootstrap(f);const c=(await f.a.query('SELECT * FROM claim_subject_v1($1,60)',[f.ids.seller])).rows[0],p=plan();
  await f.a.query('BEGIN');await enterEffect(f,p,c.run_id,c.fence);await receipt(f,p,'EFFECT');await f.a.query('SELECT seal_subject_v1($1)',[p.receipt]);await f.a.query('COMMIT');
  await f.a.query('BEGIN');await enterEffect(f, {...p,receipt:randomUUID()},c.run_id,c.fence);await f.a.query('SELECT finish_subject_recovery_v1($1)',[p.receipt]);await f.a.query('SAVEPOINT deny');
  await expect(f.a.query('UPDATE "DeletionRecord" SET attempts=attempts+1')).rejects.toMatchObject({code:'42501'});await f.a.query('ROLLBACK TO deny');await f.a.query('COMMIT');
  await expect(enterEffect(f,plan(),c.run_id,'0')).rejects.toMatchObject({code:'42501'});
  expect((await f.a.query('SELECT attempts,cursor FROM "DeletionRecord"')).rows).toEqual([{attempts:1,cursor:p.receipt}]);
 }finally{await f.a.query('ROLLBACK');await f.close();}
});
it('subject finalizer expiry rolls back effect and receipt; recovery independently rechecks expiry',async()=>{
 const f=await fixture();const clocks:Record<string,unknown>={};const diagnostic=!!process.env.B1_SUBJECT_DIAGNOSTIC;try {
  await bootstrap(f);const p=plan();
  // One fixed simple-protocol batch removes scheduling gaps without changing
  // claim(1). Explicit COMMIT ends JOB authority before the effect transaction.
  // Only generated UUID literals are interpolated; no arbitrary SQL/payload API.
  const subject=f.ids.seller,key=p.key,id=p.receipt;
  if(![subject,key,id].every(v=>/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v)))throw new Error('FIXTURE_UUID_REQUIRED');
  const snapshot=(stage:string)=>diagnostic?`SELECT '${stage}' snapshot_stage,clock_timestamp()::text db_clock,now()::text transaction_clock,
   lease_until::text,extract(epoch FROM lease_until-clock_timestamp())::float8 gap_seconds,run_id,fence::text,phase,attempts,cursor FROM "DeletionRecord" WHERE subject_id='${subject}'`:'';
  try{
   const results=await f.a.query(`BEGIN;SELECT * FROM claim_subject_v1('${subject}',1);${snapshot('initial_claim_return')};COMMIT;
    BEGIN;${process.env.B1_SUBJECT_DIAGNOSTIC==='initial'?'SELECT pg_sleep(1.2);':''}${snapshot('initial_before_entry')};
    SELECT enter_subject_effect_v1('SubjectEffectFixture.v1','${subject}',
     (SELECT run_id FROM "DeletionRecord" WHERE subject_id='${subject}'),(SELECT fence FROM "DeletionRecord" WHERE subject_id='${subject}'),
     '${key}','${'e'.repeat(64)}','${id}');
    SELECT prepare_subject_v1();UPDATE "DeletionRecord" SET cursor='${id}',attempts=attempts+1 WHERE subject_id='${subject}';
    INSERT INTO "MutationReceipt"(id,principal_id,command,client_key,payload_hash,resource_kind,resource_id,result_version,outcome)
     SELECT '${id}',id,'SubjectEffectFixture.v1','${key}','${'e'.repeat(64)}','DeletionRecord','${subject}',1,'CHECKPOINTED' FROM "MutationPrincipal" WHERE service_name='deletion.v1';
    ${snapshot('initial_effect')}`) as unknown as {rows:Record<string,unknown>[]}[];
   const claim=results[1]?.rows[0];if(!claim)throw new Error('CLAIM_RESULT_REQUIRED');
   for(const result of results){const row=result.rows[0];if(row?.snapshot_stage){clocks[row.snapshot_stage as string]=row;expect(row.run_id).toBe(claim.run_id);expect(row.fence).toBe(claim.fence);}}
  }catch(error){
   if(diagnostic){clocks.error=subjectError(error);clocks.installed_entry=await subjectEntryBody(f.db.c,f.db.schema);
    const current=(await f.db.c.query('SELECT run_id,fence FROM "DeletionRecord" WHERE subject_id=$1',[subject])).rows[0];
    clocks.initial_failed=await subjectClock(f.db.c,subject,current.run_id,current.fence);}throw error;
  }
  await f.a.query('SELECT pg_sleep(GREATEST(0,extract(epoch FROM lease_until-clock_timestamp()))+0.02) FROM "DeletionRecord"');
  await expect(f.a.query('SELECT seal_subject_v1($1)',[p.receipt])).rejects.toMatchObject({code:'42501'});await f.a.query('ROLLBACK');
  expect((await f.a.query('SELECT attempts,cursor FROM "DeletionRecord"')).rows).toEqual([{attempts:0,cursor:null}]);
  // Keep takeover(1) cost-neutral. JOB authority commits separately, but the
  // fixed simple-protocol batch has no client scheduling gap before entry.
  let n:{run_id:string;fence:string};
  try{
   const results=await f.a.query(`BEGIN;SELECT * FROM takeover_subject_v1('${subject}',1);${snapshot('takeover_return')};COMMIT;
    BEGIN;${process.env.B1_SUBJECT_DIAGNOSTIC==='1'?'SELECT pg_sleep(1.2);':''}${snapshot('before_entry')};
    SELECT enter_subject_effect_v1('SubjectEffectFixture.v1','${subject}',
     (SELECT run_id FROM "DeletionRecord" WHERE subject_id='${subject}'),(SELECT fence FROM "DeletionRecord" WHERE subject_id='${subject}'),
     '${key}','${'e'.repeat(64)}','${id}');${snapshot('entry_accepted')};
    SELECT prepare_subject_v1();UPDATE "DeletionRecord" SET cursor='${id}',attempts=attempts+1 WHERE subject_id='${subject}';
    INSERT INTO "MutationReceipt"(id,principal_id,command,client_key,payload_hash,resource_kind,resource_id,result_version,outcome)
     SELECT '${id}',id,'SubjectEffectFixture.v1','${key}','${'e'.repeat(64)}','DeletionRecord','${subject}',1,'CHECKPOINTED' FROM "MutationPrincipal" WHERE service_name='deletion.v1';
    SELECT seal_subject_v1('${id}');COMMIT;`) as unknown as {rows:Record<string,unknown>[]}[];
   n=results[1]?.rows[0] as {run_id:string;fence:string};if(!n)throw new Error('TAKEOVER_RESULT_REQUIRED');
   for(const result of results){const row=result.rows[0];if(row?.snapshot_stage){clocks[row.snapshot_stage as string]=row;expect(row.run_id).toBe(n.run_id);expect(row.fence).toBe(n.fence);}}
  }catch(error){
   if(diagnostic){clocks.error=subjectError(error);clocks.installed_entry=await subjectEntryBody(f.db.c,f.db.schema);
    const current=(await f.db.c.query('SELECT run_id,fence FROM "DeletionRecord" WHERE subject_id=$1',[subject])).rows[0];
    clocks.failed_entry=await subjectClock(f.db.c,subject,current.run_id,current.fence);}throw error;
  }
  expect((await f.a.query('SELECT attempts,cursor,run_id=$1::uuid run_matches,fence=$2::bigint fence_matches FROM "DeletionRecord"',[n.run_id,n.fence])).rows[0]).toMatchObject({attempts:1,cursor:p.receipt,run_matches:true,fence_matches:true});
  if(diagnostic)clocks.committed=await subjectClock(f.a,subject,n.run_id,n.fence);
  expect((await f.a.query('SELECT count(*)::int n FROM "MutationReceipt" WHERE id=$1',[p.receipt])).rows[0].n).toBe(1);
  await f.a.query('BEGIN');await enterEffect(f,{...p,receipt:randomUUID()},n.run_id,n.fence);
  await f.a.query('SELECT pg_sleep(GREATEST(0,extract(epoch FROM lease_until-clock_timestamp()))+0.02) FROM "DeletionRecord"');
  expect((await f.a.query('SELECT extract(epoch FROM lease_until-clock_timestamp())::float8 gap_seconds FROM "DeletionRecord"')).rows[0].gap_seconds).toBeLessThan(0);
  if(diagnostic)clocks.recovery_expired=await subjectClock(f.a,f.ids.seller,n.run_id,n.fence);
  for(const fn of ['finish_subject_recovery_v1','finish_recovery_v1']) {
   await f.a.query('SAVEPOINT deny_expired');
   await expect(f.a.query(`SELECT ${fn}($1)`,[p.receipt])).rejects.toMatchObject({code:'42501'});
   await f.a.query('ROLLBACK TO deny_expired');
  }
  clocks.both_recovery_finalizers_denied=true;
 }finally{await f.a.query('ROLLBACK');try{if(diagnostic)await saveSubjectClock(f.db.schema,clocks);}finally{await f.close();}}
});
it('sealed subject effect holds persisted fence through COMMIT; expired takeover demonstrably waits',async()=>{
 const f=await fixture();let takeover:Promise<unknown>|undefined;try {
  await bootstrap(f);const c=(await f.a.query('SELECT * FROM claim_subject_v1($1,1)',[f.ids.seller])).rows[0],p=plan();
  await f.a.query('BEGIN');await enterEffect(f,p,c.run_id,c.fence);await receipt(f,p,'EFFECT');await f.a.query('SELECT seal_subject_v1($1)',[p.receipt]);
  await f.db.c.query('SELECT pg_sleep(GREATEST(0,extract(epoch FROM lease_until-clock_timestamp()))+0.02) FROM "DeletionRecord"');
  const pid=(await f.b.query('SELECT pg_backend_pid() pid')).rows[0].pid;
  takeover=f.b.query('SELECT * FROM takeover_subject_v1($1,60)',[f.ids.seller]);
  let blocked=false;for(let i=0;i<100;i++){blocked=(await f.db.c.query('SELECT cardinality(pg_blocking_pids($1))>0 blocked',[pid])).rows[0].blocked;if(blocked)break;await delay(10);}expect(blocked).toBe(true);
  expect((await f.db.c.query('SELECT attempts,cursor,fence::text FROM "DeletionRecord"')).rows).toEqual([{attempts:0,cursor:null,fence:'1'}]);
  await f.a.query('COMMIT');await takeover;
  expect((await f.a.query('SELECT attempts,cursor,fence::text FROM "DeletionRecord"')).rows).toEqual([{attempts:1,cursor:p.receipt,fence:'2'}]);
 }finally{await f.a.query('ROLLBACK');await Promise.allSettled([takeover]);await f.close();}
});

it('subject gates deny cross-subject, timestamp, phase and lease changes; READY cannot enter a late User command',async()=>{
 const f=await fixture();try {
  await f.db.c.query(`GRANT INSERT,UPDATE ON "DeletionRecord" TO "${f.role}"`);
  const p=plan();await f.a.query('BEGIN');await init(f,p);await f.a.query('SELECT prepare_subject_v1()');
  for(const sql of [
   'UPDATE "DeletionRecord" SET effective_deleted_at=now(),purge_at=(now() AT TIME ZONE \'UTC\'+interval \'6 months\') AT TIME ZONE \'UTC\',phase=\'DELETED_COMPLETE\'',
   'UPDATE "DeletionRecord" SET fence=fence+1',
   'UPDATE "DeletionRecord" SET cursor=\'arbitrary\'',
   `INSERT INTO "DeletionRecord"(subject_id,phase) VALUES('${f.ids.buyer}','DISABLED')`,
  ]) {await f.a.query('SAVEPOINT deny');await expect(f.a.query(sql)).rejects.toMatchObject({code:'42501'});await f.a.query('ROLLBACK TO deny');}
  await expect(f.a.query('SELECT enter_auth_v1($1,$2,$3,$2,$4,$5,$6,$7)',['Fixture.v1',f.ids.buyer,f.buyerSession,f.ids.variant,'late-user','e'.repeat(64),randomUUID()])).rejects.toMatchObject({code:'42501'});
  await f.a.query('ROLLBACK');
 }finally{await f.a.query('ROLLBACK');await f.close();}
});

it('subject isolation, private helper/trigger grants and job-owner compartment rights are fail closed',async()=>{
 const f=await fixture();try {
  for(const isolation of ['READ UNCOMMITTED','REPEATABLE READ','SERIALIZABLE']) {
   await f.a.query(`BEGIN ISOLATION LEVEL ${isolation}`);await f.a.query('SELECT 1');
   await expect(init(f,plan())).rejects.toMatchObject({code:'0A000'});await f.a.query('ROLLBACK');
  }
  const helper='enter_subject_domain_v1(text,uuid,uuid,bigint,text,text,uuid,boolean)';
  await f.db.c.query(`GRANT EXECUTE ON FUNCTION ${helper} TO "${f.role}"`);
  await expect(provisionGuardOwner(f.db.c,f.db.schema,f.guard)).rejects.toThrow('GUARD_FUNCTION_DRIFT');
  await f.db.c.query(`REVOKE EXECUTE ON FUNCTION ${helper} FROM "${f.role}"`);
  await f.db.c.query(`GRANT EXECUTE ON FUNCTION "${f.db.schema}_guard".subject_admit_v1() TO "${f.role}"`);
  await expect(provisionGuardOwner(f.db.c,f.db.schema,f.guard)).rejects.toThrow('GUARD_PRIVATE_FUNCTION_DRIFT');
  await f.db.c.query(`REVOKE EXECUTE ON FUNCTION "${f.db.schema}_guard".subject_admit_v1() FROM "${f.role}"`);
  await provisionGuardOwner(f.db.c,f.db.schema,f.guard);await provisionJobOwner(f.db.c,f.db.schema,f.jobOwner,f.guard);
  expect((await f.db.c.query('SELECT has_column_privilege($1,\'"User"\',\'id\',\'SELECT\') u,has_column_privilege($1,\'"User"\',\'email_norm\',\'SELECT\') contact,has_column_privilege($1,\'"RetainedEvidence"\',\'encrypted_payload\',\'SELECT\') e,has_column_privilege($2,\'"RetainedEvidence"\',\'encrypted_payload\',\'SELECT\') g',[f.jobOwner,f.guard])).rows).toEqual([{u:true,contact:false,e:false,g:false}]);
 }finally{await f.a.query('ROLLBACK');await f.close();}
});
