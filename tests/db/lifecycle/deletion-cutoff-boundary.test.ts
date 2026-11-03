import { randomUUID } from 'node:crypto';
import { expect,test,vi } from 'vitest';
import { PgDeletionRepository,retainedCiphertextReadSql as readSql } from '../../../src/server/lifecycle/projection';
import { DeletionService } from '../../../src/server/lifecycle/service';
import { deletionRuntimeFixture } from './deletion-runtime-fixture';
vi.mock('server-only',()=>({}));

// NON-SECURITY synthetic envelope only. No claim that SQL can revoke plaintext,
// key material or ciphertext bytes already emitted into the transport.

async function fixture() {
 const f=await deletionRuntimeFixture();
 try {
  await f.db.c.query(`INSERT INTO "${f.db.schema}_guard".command VALUES($1,'RetentionRead.v1','SUBJECT_EFFECT',1)`,[f.role]);
  const repo=new PgDeletionRepository(f.pool,{seal:async()=>({encrypted_payload:new Uint8Array([1]),key_ref:'NON_SECURITY_TEST_DOUBLE'})});
  await f.pool.query('SELECT request_deletion_v1($1,$2)',[f.ids.seller,f.sid]);
  await f.pool.query('SELECT deletion_acquire_v1($1)',[f.ids.seller]);
  const service=new DeletionService(repo,{prepare:async()=>{}});
  let d=await repo.read(f.ids.seller);
  for(let n=0;n<100 && d.phase!=='DELETED_COMPLETE';n++)d=await service.step(d,100);
  expect(d.phase).toBe('DELETED_COMPLETE');
  const id=(await f.db.c.query('SELECT opaque_evidence_id FROM "RetainedEvidence" WHERE subject_id=$1',[d.subject_id])).rows[0].opaque_evidence_id as string;
  const args=[d.subject_id,id,randomUUID()];
  expect((await f.pool.query('SELECT session_user,current_user')).rows[0]).toEqual({session_user:f.role,current_user:f.role});
  await f.pool.query('SELECT retention_audit_v1($1,$2,$3)',args);
  // Migrator-only clock fixture: one seed, equal evidence/subject deadline,
  // preserving the six-calendar-month relation. No runtime DDL/DML grant.
  await f.db.c.query('ALTER TABLE "DeletionRecord" DISABLE TRIGGER guard_admit');
  await f.db.c.query('ALTER TABLE "RetainedEvidence" DISABLE TRIGGER guard_admit');
  try {
   await f.db.c.query('BEGIN');
   await f.db.c.query(`WITH seed AS MATERIALIZED (SELECT ((clock_timestamp()+interval '1 second') AT TIME ZONE 'UTC'-interval '6 months') AT TIME ZONE 'UTC' completed) UPDATE "DeletionRecord" SET effective_deleted_at=seed.completed,purge_at=(seed.completed AT TIME ZONE 'UTC'+interval '6 months') AT TIME ZONE 'UTC' FROM seed WHERE subject_id=$1`,[d.subject_id]);
   await f.db.c.query('UPDATE "RetainedEvidence" e SET purge_at=d.purge_at FROM "DeletionRecord" d WHERE e.subject_id=d.subject_id AND d.subject_id=$1',[d.subject_id]);
   await f.db.c.query('COMMIT');
  }finally{
   await f.db.c.query('ROLLBACK');
   await f.db.c.query('ALTER TABLE "RetainedEvidence" ENABLE TRIGGER guard_admit');
   await f.db.c.query('ALTER TABLE "DeletionRecord" ENABLE TRIGGER guard_admit');
  }
  return {...f,args};
 }catch(error){await f.close();throw error;}
}

test('G02 held result is denied during materialization, before any ciphertext enters its spool',async()=>{
 const f=await fixture();const c=await f.pool.connect();try {
  await c.query('BEGIN');
  await c.query(`DECLARE boundary_held NO SCROLL CURSOR WITH HOLD FOR ${readSql}`,f.args);
  expect((await f.db.c.query('SELECT clock_timestamp()<purge_at before FROM "DeletionRecord" WHERE subject_id=$1',[f.args[0]])).rows[0].before).toBe(true);
  await expect(c.query('COMMIT')).rejects.toThrow('RETAINED_READ_DENIED');
  await expect(c.query('FETCH ALL FROM boundary_held')).rejects.toMatchObject({code:'34000'});
 }finally{await c.query('ROLLBACK');await c.query('CLOSE ALL');c.release();await f.close();}
});

test('G02 a scalar result can be delayed past cutoff within one statement without any held cursor',async()=>{
 const f=await fixture();try {
  const result=await f.pool.query(`WITH evidence AS MATERIALIZED (
   SELECT retention_read_v1($1,$2,$3) payload
  ) SELECT evidence.payload,clock_timestamp()>=(evidence.payload->>'purge_at')::timestamptz expired,
   (SELECT count(*)::int FROM pg_cursors WHERE is_holdable) held_cursors
  FROM evidence CROSS JOIN LATERAL (
   SELECT pg_sleep(greatest(0,extract(epoch FROM ((evidence.payload->>'purge_at')::timestamptz-clock_timestamp())))+0.02)
  ) delayed`,f.args).then(r=>({denied:false,ciphertext:r.rows[0]?.payload.ciphertext,expired:r.rows[0]?.expired,held_cursors:r.rows[0]?.held_cursors}),error=>({denied:true,message:String(error)}));
  console.log('G02_NO_CURSOR_FIRST_DELIVERY',result);
  expect(result).toMatchObject({denied:true,message:expect.stringContaining('RETAINED_READ_DENIED')});
 }finally{await f.close();}
});

test('canonical standalone read remains audited and current-clock gated inside a long transaction',async()=>{
 const f=await fixture();const c=await f.pool.connect();try {
  await c.query('BEGIN');
  const before=(await c.query(readSql,f.args)).rows[0].result;
  expect(before.ciphertext).toBe('01');
  await f.db.c.query(`SELECT pg_sleep(greatest(0,extract(epoch FROM (purge_at-clock_timestamp())))+0.02) FROM "DeletionRecord" WHERE subject_id=$1`,[f.args[0]]);
  expect((await c.query('SELECT now()<$1::timestamptz frozen,clock_timestamp()>=$1::timestamptz expired',[before.purge_at])).rows[0]).toEqual({frozen:true,expired:true});
  await expect(c.query(readSql,f.args)).rejects.toThrow('RETAINED_READ_DENIED');
  await c.query('ROLLBACK');
  expect(before.ciphertext).toBe('01'); // Already delivered bytes cannot be revoked.
  expect((await f.db.c.query('SELECT count(*)::int n FROM "RetentionReadAudit" WHERE request_id=$1',[f.args[2]])).rows[0].n).toBe(1);
  for(const sql of ['SELECT * FROM "RetainedEvidence"','SELECT * FROM "ReadableRetainedEvidence"','SELECT * FROM "DeletionEnvelope"'])await expect(c.query(sql)).rejects.toMatchObject({code:'42501'});
 }finally{await c.query('ROLLBACK');c.release();await f.close();}
});

test('canonical read waiting on a subject lock rechecks cutoff after the wait',async()=>{
 const f=await fixture();const c=await f.pool.connect();try {
  const pid=(await c.query('SELECT pg_backend_pid() pid')).rows[0].pid;
  await f.db.c.query('BEGIN');
  await f.db.c.query('SELECT subject_id FROM "DeletionRecord" WHERE subject_id=$1 FOR UPDATE',[f.args[0]]);
  const pending=c.query(readSql,f.args).then(()=>({denied:false,message:''}),error=>({denied:true,message:String(error)}));
  let waiting=false;
  for(let n=0;n<50 && !waiting;n++){
   waiting=(await f.db.c.query("SELECT wait_event_type='Lock' waiting FROM pg_stat_activity WHERE pid=$1",[pid])).rows[0]?.waiting===true;
   if(!waiting)await f.db.c.query('SELECT pg_sleep(0.01)');
  }
  expect(waiting).toBe(true);
  await f.db.c.query(`SELECT pg_sleep(greatest(0,extract(epoch FROM (purge_at-clock_timestamp())))+0.02) FROM "DeletionRecord" WHERE subject_id=$1`,[f.args[0]]);
  await f.db.c.query('COMMIT');
  expect(await pending).toEqual({denied:true,message:expect.stringContaining('RETAINED_READ_DENIED')});
 }finally{await f.db.c.query('ROLLBACK');c.release();await f.close();}
});

test('non-held cursor cannot evaluate the retained read even before cutoff',async()=>{
 const f=await fixture();const c=await f.pool.connect();try {
  await c.query('BEGIN');
  await c.query(`DECLARE boundary_late NO SCROLL CURSOR FOR ${readSql}`,f.args);
  await expect(c.query('FETCH ALL FROM boundary_late')).rejects.toThrow('RETAINED_READ_DENIED');
 }finally{await c.query('ROLLBACK');c.release();await f.close();}
});

test('standalone shape cannot be spoofed by comments, nesting, aggregation, EXPLAIN or SQL PREPARE',async()=>{
 const f=await fixture();const c=await f.pool.connect();try {
  // The sanctioned path remains usable with a named extended-protocol plan.
  expect((await c.query({name:'boundary_canonical',text:readSql,values:f.args})).rows[0].result.ciphertext).toBe('01');
  const shapes=[
   `/* ${readSql} */ ${readSql}`,
   `${readSql} /* standalone */`,
   `SELECT * FROM (${readSql}) materialized`,
   `WITH materialized AS MATERIALIZED (${readSql}) SELECT * FROM materialized`,
   'SELECT jsonb_agg(retention_read_v1($1::uuid,$2::uuid,$3::uuid)) result',
   `EXPLAIN ANALYZE ${readSql}`,
   `CREATE TEMP TABLE boundary_copy AS ${readSql}`,
  ];
  for(const sql of shapes)await expect(c.query(sql,f.args)).rejects.toThrow('RETAINED_READ_DENIED');
  await c.query(`PREPARE boundary_prepared(uuid,uuid,uuid) AS ${readSql}`);
  // SQL EXECUTE is not the extended protocol. Even NULL inputs hit the shape
  // denial before admission/subject lookup. No text substitution is admitted.
  await expect(c.query('EXECUTE boundary_prepared(NULL,NULL,NULL)')).rejects.toThrow('RETAINED_READ_DENIED');
  await c.query('DEALLOCATE boundary_prepared');
 }finally{c.release();await f.close();}
});
