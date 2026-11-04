import { randomUUID } from 'node:crypto';
import { expect,test,vi } from 'vitest';
import { PgDeletionRepository,PgRetentionRepository,retainedCiphertextReadSql as readSql } from '../../../src/server/lifecycle/projection';
import { DeletionService } from '../../../src/server/lifecycle/service';
import { RetentionService } from '../../../src/server/lifecycle/retention';
import type { RetentionEnvelopeBackend } from '../../../src/server/lifecycle/envelope';
import type { SubjectKeyDeadlineBackend } from '../../../src/server/lifecycle/key-deadline';
import { deletionRuntimeFixture } from './deletion-runtime-fixture';
vi.mock('server-only',()=>({}));

// NON-SECURITY: synthetic ciphertext, envelope and key assertions only. Actual
// restricted LOGIN/committed audit/cursor/lock/clock behavior runs on PostgreSQL.
async function fixture() {
 const f=await deletionRuntimeFixture();
 try {
  await f.db.c.query(`INSERT INTO "${f.db.schema}_guard".command VALUES($1,'RetentionRead.v1','SUBJECT_EFFECT',1)`,[f.role]);
  const deletion=new PgDeletionRepository(f.pool,{seal:async()=>({encrypted_payload:new Uint8Array([1]),key_ref:'NON_SECURITY_TEST_DOUBLE'})});
  await f.pool.query('SELECT request_deletion_v1($1,$2)',[f.ids.seller,f.sid]);
  await f.pool.query('SELECT deletion_acquire_v1($1)',[f.ids.seller]);
  const service=new DeletionService(deletion,{prepare:async()=>{}});
  let d=await deletion.read(f.ids.seller);
  for(let n=0;n<100 && d.phase!=='DELETED_COMPLETE';n++)d=await service.step(d,100);
  expect(d.phase).toBe('DELETED_COMPLETE');
  const id=(await f.db.c.query('SELECT opaque_evidence_id FROM "RetainedEvidence" WHERE subject_id=$1',[d.subject_id])).rows[0].opaque_evidence_id as string;
  const args=[d.subject_id,id,randomUUID()];
  const identity=(await f.pool.query('SELECT session_user,current_user')).rows[0];
  expect(identity).toEqual({session_user:f.role,current_user:f.role});
  // Commit the audit under the real restricted LOGIN before beginning the read
  // transaction. Neither cursor nor rollback may erase this intent record.
  await f.pool.query('SELECT retention_audit_v1($1,$2,$3)',args);
  expect((await f.db.c.query('SELECT reader,request_id FROM "RetentionReadAudit" WHERE request_id=$1',[args[2]])).rows).toEqual([{reader:f.role,request_id:args[2]}]);
  // Migrator-only synthetic near-deadline fixture; runtime gets no DDL/DML.
  // Keep the subject/evidence deadline equality and six-calendar-month relation.
  // This reseeds clocks only; it does not exercise external finalization.
  const arm=async()=>{
   await f.db.c.query('ALTER TABLE "DeletionRecord" DISABLE TRIGGER guard_admit');
   await f.db.c.query('ALTER TABLE "RetainedEvidence" DISABLE TRIGGER guard_admit');
   try {
    await f.db.c.query('BEGIN');
    await f.db.c.query(`WITH seed AS MATERIALIZED (SELECT ((clock_timestamp()+interval '1 second') AT TIME ZONE 'UTC'-interval '6 months') AT TIME ZONE 'UTC' completed) UPDATE "DeletionRecord" SET effective_deleted_at=seed.completed,purge_at=(seed.completed AT TIME ZONE 'UTC'+interval '6 months') AT TIME ZONE 'UTC' FROM seed WHERE subject_id=$1`,[d.subject_id]);
    await f.db.c.query(`UPDATE "RetainedEvidence" e SET purge_at=d.purge_at FROM "DeletionRecord" d WHERE e.subject_id=d.subject_id AND d.subject_id=$1`,[d.subject_id]);
    await f.db.c.query('COMMIT');
   }finally{
    await f.db.c.query('ROLLBACK');
    await f.db.c.query('ALTER TABLE "RetainedEvidence" ENABLE TRIGGER guard_admit');
    await f.db.c.query('ALTER TABLE "DeletionRecord" ENABLE TRIGGER guard_admit');
   }
   return (await f.db.c.query(`SELECT to_char(purge_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') deadline FROM "RetainedEvidence" WHERE subject_id=$1`,[d.subject_id])).rows[0].deadline as string;
  };
  const expire=async(deadline:string)=>{
   // Bounded server-clock wait, not JS millisecond truncation or a worker.
   await f.db.c.query(`SELECT pg_sleep(greatest(0,extract(epoch FROM ($1::timestamptz-clock_timestamp())))+0.02)`,[deadline]);
   expect((await f.db.c.query('SELECT clock_timestamp()>=$1::timestamptz expired',[deadline])).rows[0].expired).toBe(true);
  };
  const auditSurvives=async()=>expect((await f.db.c.query('SELECT count(*)::int n FROM "RetentionReadAudit" WHERE request_id=$1',[args[2]])).rows[0].n).toBe(1);
  return {...f,d,id,args,arm,expire,auditSurvives};
 }catch(error){await f.close();throw error;}
}

test('restricted scalar delivery crosses evidence cutoff in a pre-cutoff transaction; committed audit and raw denial survive',async()=>{
 const f=await fixture();const c=await f.pool.connect();try {
  const deadline=await f.arm();
  await c.query('BEGIN');
  const before=(await c.query(readSql,f.args)).rows[0].result;
  expect(before.ciphertext).toBe('01');expect(before.purge_at).toBe(deadline);
  await f.expire(deadline);
  expect((await c.query('SELECT now()<$1::timestamptz frozen,clock_timestamp()>=$1::timestamptz expired',[deadline])).rows[0]).toEqual({frozen:true,expired:true});
  await expect(c.query(readSql,f.args)).rejects.toThrow('RETAINED_READ_DENIED');
  await c.query('ROLLBACK');
  // Already delivered bytes persist; SQL denial is not erasure or key expiry.
  expect(before.ciphertext).toBe('01');
  await f.auditSurvives();
  await expect(new PgRetentionRepository(f.pool).readCiphertext(f.d.subject_id,f.id)).rejects.toThrow('RETAINED_READ_DENIED');
  for(const sql of ['SELECT * FROM "RetainedEvidence"','SELECT * FROM "ReadableRetainedEvidence"','SELECT * FROM "DeletionEnvelope"'])await expect(f.pool.query(sql)).rejects.toMatchObject({code:'42501'});
  expect((await f.db.c.query('SELECT count(*)::int n FROM "RetainedEvidence" WHERE subject_id=$1',[f.d.subject_id])).rows[0].n).toBe(1);
 }finally{await c.query('ROLLBACK');c.release();await f.close();}
});

test('restricted scalar read waiting on a subject lock rechecks cutoff after the lock is released',async()=>{
 const f=await fixture();const c=await f.pool.connect();try {
  const deadline=await f.arm();
  await c.query('BEGIN');
  const pid=(await c.query('SELECT pg_backend_pid() pid')).rows[0].pid;
  await f.db.c.query('BEGIN');
  await f.db.c.query('SELECT subject_id FROM "DeletionRecord" WHERE subject_id=$1 FOR UPDATE',[f.d.subject_id]);
  const pending=c.query(readSql,f.args).then(()=>({denied:false,message:''}),error=>({denied:true,message:String(error)}));
  let waiting=false;
  for(let n=0;n<50 && !waiting;n++) {
   waiting=(await f.db.c.query("SELECT wait_event_type='Lock' waiting FROM pg_stat_activity WHERE pid=$1",[pid])).rows[0]?.waiting===true;
   if(!waiting)await f.db.c.query('SELECT pg_sleep(0.01)');
  }
  expect(waiting).toBe(true);
  await f.expire(deadline);await f.db.c.query('COMMIT');
  expect(await pending).toEqual({denied:true,message:expect.stringContaining('RETAINED_READ_DENIED')});
  await c.query('ROLLBACK');await f.auditSurvives();
 }finally{await f.db.c.query('ROLLBACK');await c.query('ROLLBACK');c.release();await f.close();}
});

test('restricted non-held cursor declared before cutoff denies first evaluation after cutoff',async()=>{
 const f=await fixture();const c=await f.pool.connect();try {
  const deadline=await f.arm();await c.query('BEGIN');
  await c.query('DECLARE retention_late NO SCROLL CURSOR FOR SELECT retention_read_v1($1,$2,$3) evidence',f.args);
  await f.expire(deadline);
  await expect(c.query('FETCH ALL FROM retention_late')).rejects.toThrow('RETAINED_READ_DENIED');
  await c.query('ROLLBACK');await f.auditSurvives();
 }finally{await c.query('ROLLBACK');c.release();await f.close();}
});

test('restricted held cursor materialization denies before spool; no later ciphertext FETCH exists',async()=>{
 const f=await fixture();const c=await f.pool.connect();try {
  const deadline=await f.arm();await c.query('BEGIN');
  await c.query('DECLARE retention_held NO SCROLL CURSOR WITH HOLD FOR SELECT retention_read_v1($1,$2,$3) evidence',f.args);
  // Stronger accepted sole025 shape gate: deny materialization at COMMIT, not
  // only a late FETCH. Original failing test remains at diagnostic73f85a0 and
  // its raw RED log; revised G02 does not remove the stronger SQL shape guard.
  await expect(c.query('COMMIT')).rejects.toThrow('RETAINED_READ_DENIED');
  await c.query('ROLLBACK');
  await f.expire(deadline);await f.auditSurvives();
  await expect(c.query('FETCH ALL FROM retention_held')).rejects.toMatchObject({code:'34000'});
 }finally{await c.query('ROLLBACK');await c.query('CLOSE ALL');c.release();await f.close();}
});

test('cached ciphertext cannot authorize external decrypt at equality or after its exact deadline',async()=>{
 const f=await fixture();try {
  const evidence=await new PgRetentionRepository(f.pool).readCiphertext(f.d.subject_id,f.id);
  const open=vi.fn(async()=>new Uint8Array([9]));
  const envelope:RetentionEnvelopeBackend={evidence:'NON_SECURITY_TEST_DOUBLE',readiness:async()=>true,seal:async()=>{throw new Error('unused');},open,verifyInventory:async()=>true};
  let now=evidence.purge_at;
  const key:SubjectKeyDeadlineBackend={evidence:'NON_SECURITY_TEST_DOUBLE',readiness:async()=>true,schedule:async()=>{throw new Error('unused');},
   current:async(subject_id,nonce)=>({subject_id,nonce,key_ref:evidence.key_ref,purge_at:evidence.purge_at,authority:'NON-SECURITY',status:'SCHEDULED_IRREVERSIBLE',observed_at:now,signed_attestation:'NON-SECURITY'}),verify:async()=>true};
  const service=new RetentionService({readCiphertext:async()=>evidence},key,envelope,{allowNonSecurity:true,now:()=>now});
  await expect(service.read(f.d.subject_id,f.id)).rejects.toThrow('RETAINED_READ_DENIED');expect(open).not.toHaveBeenCalled();
  now='2099-01-01T00:00:00.000001Z';
  await expect(service.read(f.d.subject_id,f.id)).rejects.toThrow('RETAINED_READ_DENIED');expect(open).not.toHaveBeenCalled();
  // This injected exact clock proves orchestration only, NOT a real authority's
  // irreversible destruction or a wall-clock PostgreSQL equality measurement.
 }finally{await f.close();}
});
test.each(['authority','envelope'] as const)('G02-K03 restricted audited read crosses real database cutoff during %s wait; wrapper and retry deny',async(wait)=>{
 const f=await fixture();try {
  const deadline=await f.arm();const bytes=new Uint8Array([9]);
  const open=vi.fn(async()=>{if(wait==='envelope')await f.expire(deadline);return bytes;});
  const envelope:RetentionEnvelopeBackend={evidence:'NON_SECURITY_TEST_DOUBLE',readiness:async()=>true,seal:async()=>{throw new Error('unused');},open,verifyInventory:async()=>true};
  const key:SubjectKeyDeadlineBackend={evidence:'NON_SECURITY_TEST_DOUBLE',readiness:async()=>true,schedule:async()=>{throw new Error('unused');},
   current:async(subject_id,nonce)=>{
    const observed_at=new Date().toISOString();
    if(wait==='authority')await f.expire(deadline);
    return {subject_id,nonce,key_ref:'NON_SECURITY_TEST_DOUBLE',purge_at:deadline,authority:'NON-SECURITY',status:'SCHEDULED_IRREVERSIBLE',observed_at,signed_attestation:'NON-SECURITY'};
   },verify:async()=>true};
  const service=new RetentionService(new PgRetentionRepository(f.pool),key,envelope,{allowNonSecurity:true});
  await expect(service.read(f.d.subject_id,f.id)).rejects.toThrow('RETAINED_READ_DENIED');
  if(wait==='authority')expect(open).not.toHaveBeenCalled();
  else {expect(open).toHaveBeenCalledTimes(1);expect(bytes).toEqual(new Uint8Array([0]));}
  await expect(service.read(f.d.subject_id,f.id)).rejects.toThrow('RETAINED_READ_DENIED');
  expect((await f.db.c.query('SELECT count(*)::int n FROM "RetentionReadAudit" WHERE subject_id=$1',[f.d.subject_id])).rows[0].n).toBe(2);
  await f.auditSurvives();
  // Real PostgreSQL wait/expiry and committed LOGIN audit; fake decrypt bytes
  // only. No assertion of internal external-service decision or key erasure.
 }finally{await f.close();}
});
