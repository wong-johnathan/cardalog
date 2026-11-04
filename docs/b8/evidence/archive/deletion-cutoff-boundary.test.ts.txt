import { randomUUID } from 'node:crypto';
import pg from 'pg';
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

test('G02 canonical extended Execute must not first deliver ciphertext after cutoff when Flush and Sync are withheld',async()=>{
 const f=await fixture();const c=new pg.Client(f.settings);
 let connection:pg.Connection|undefined;
 let synchronized=false;
 let socketBytes=0;
 const rows:Record<string,unknown>[]=[];
 const countBytes=(chunk:Buffer)=>{socketBytes+=chunk.length;};
 try {
  await c.connect();
  const identity=(await c.query('SELECT session_user,current_user,pg_backend_pid() pid')).rows[0];
  expect(identity).toMatchObject({session_user:f.role,current_user:f.role});
  const query=new pg.Query<Record<string,unknown>>(readSql,f.args);
  // The real installed pg driver's serializer/parser/authentication remain in
  // use. Override only submission so Execute is actually sent, but neither
  // Flush nor Sync is sent until after the independent server clock expires.
  query.submit=con=>{
   connection=con;
   con.stream.on('data',countBytes);
   con.parse({text:readSql,name:'',types:[]},false);
   con.bind({portal:'',statement:'',values:f.args},false);
   con.describe({type:'P',name:''},false);
   con.execute({portal:''},false); // Omitted row limit serializes to zero (all).
  };
  query.on('row',row=>rows.push(row));
  const finished=new Promise<{error:string|null}>(resolve=>{
   query.on('end',()=>resolve({error:null}));
   query.on('error',error=>resolve({error:String(error)}));
  });
  c.query(query);
  let completedBeforeCutoff=false;
  let observedState:Record<string,unknown>|undefined;
  // Extended protocol remains "active" until Sync even after Execute ends.
  // ClientRead plus the retained-table lock proves execution reached the
  // evidence read and returned to waiting for another frontend message; Parse
  // alone does not acquire this function-internal relation lock. Observation
  // is on a separate migrator connection, not a client delivery assertion.
  for(let n=0;n<100;n++){
   observedState=(await f.db.c.query(`SELECT state,wait_event,query,
    clock_timestamp()<d.purge_at before_cutoff,
    EXISTS(SELECT 1 FROM pg_locks l WHERE l.pid=a.pid AND l.granted
     AND l.relation='"RetainedEvidence"'::regclass) evidence_read_executed
    FROM pg_stat_activity a CROSS JOIN "DeletionRecord" d
    WHERE a.pid=$1 AND d.subject_id=$2`,[identity.pid,f.args[0]])).rows[0];
   if(observedState?.wait_event==='ClientRead' && observedState?.evidence_read_executed===true){
    completedBeforeCutoff=observedState.before_cutoff===true;
    break;
   }
   await f.db.c.query('SELECT pg_sleep(0.005)');
  }
  expect(observedState).toMatchObject({state:'active',wait_event:'ClientRead',query:readSql,evidence_read_executed:true});
  expect(completedBeforeCutoff).toBe(true);
  expect(rows.length).toBe(0);
  expect(socketBytes).toBe(0);
  await f.db.c.query(`SELECT pg_sleep(greatest(0,extract(epoch FROM (purge_at-clock_timestamp())))+0.02) FROM "DeletionRecord" WHERE subject_id=$1`,[f.args[0]]);
  expect((await f.db.c.query('SELECT clock_timestamp()>=purge_at expired FROM "DeletionRecord" WHERE subject_id=$1',[f.args[0]])).rows[0].expired).toBe(true);
  const rowsBeforeSync=rows.length,socketBytesBeforeSync=socketBytes;
  expect(rowsBeforeSync).toBe(0);
  expect(socketBytesBeforeSync).toBe(0);
  connection!.sync();synchronized=true;
  const outcome=await finished;
  const result={completedBeforeCutoff,rowsBeforeSync,socketBytesBeforeSync,
   rowsAfterSync:rows.length,socketBytesAfterSync:socketBytes,error:outcome.error,
   ciphertext:(rows[0]?.result as {ciphertext?:string}|undefined)?.ciphertext};
  console.log('G02_CANONICAL_DELAYED_SYNC_FIRST_DELIVERY',result);
  // Security regression, deliberately not inverted into an "expected leak"
  // characterization. No pre-cutoff bytes were emitted to this socket/client.
  expect(result.rowsAfterSync).toBe(0);
  expect(result.error).toContain('RETAINED_READ_DENIED');
 }finally{
  if(connection && !synchronized)connection.sync();
  connection?.stream.off('data',countBytes);
  await c.end();await f.close();
 }
});
