import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { expect,test,vi } from 'vitest';
import { PgDeletionRepository,retainedCiphertextReadSql as readSql } from '../../../src/server/lifecycle/projection';
import { DeletionService } from '../../../src/server/lifecycle/service';
import { deletionRuntimeFixture } from './deletion-runtime-fixture';
import { unavailableSubjectKeyDeadlineBackend } from '../../../src/server/lifecycle/key-deadline';
import { deletionInternals } from '../../../prisma/deletion-contract';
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

test('G02-K07 mismatched trusted deadlines deny both new audit and replayed read before either cutoff',async()=>{
 const f=await fixture();try {
  // Migrator-only corruption fixture; runtime cannot change either deadline.
  await f.db.c.query('ALTER TABLE "RetainedEvidence" DISABLE TRIGGER guard_admit');
  await f.db.c.query('ALTER TABLE "RetainedEvidence" DISABLE TRIGGER validate_retention_final');
  try {await f.db.c.query('UPDATE "RetainedEvidence" SET purge_at=purge_at+interval \'1 day\' WHERE subject_id=$1',[f.args[0]]);}
  finally {
   await f.db.c.query('ALTER TABLE "RetainedEvidence" ENABLE TRIGGER validate_retention_final');
   await f.db.c.query('ALTER TABLE "RetainedEvidence" ENABLE TRIGGER guard_admit');
  }
  expect((await f.db.c.query('SELECT clock_timestamp()<purge_at before FROM "DeletionRecord" WHERE subject_id=$1',[f.args[0]])).rows[0].before).toBe(true);
  await expect(f.pool.query(readSql,f.args)).rejects.toThrow('RETAINED_READ_DENIED');
  await expect(f.pool.query('SELECT retention_audit_v1($1,$2,$3)',[f.args[0],f.args[1],randomUUID()])).rejects.toThrow('RETAINED_READ_DENIED');
  expect((await f.db.c.query('SELECT count(*)::int n FROM "RetentionReadAudit" WHERE subject_id=$1',[f.args[0]])).rows[0].n).toBe(1);
 }finally{await f.close();}
});

test('G02-K06 actual runtime LOGIN has no inherited/SET ROLE, COPY, internal or key/decrypt bypass',async()=>{
 const f=await fixture();try {
  expect((await f.pool.query(`SELECT rolcanlogin,rolsuper,rolcreatedb,rolcreaterole,rolreplication,rolbypassrls,rolinherit FROM pg_roles WHERE rolname=current_user`)).rows[0]).toEqual({rolcanlogin:true,rolsuper:false,rolcreatedb:false,rolcreaterole:false,rolreplication:false,rolbypassrls:false,rolinherit:false});
  expect((await f.pool.query(`SELECT r.rolname FROM pg_roles r WHERE r.rolname<>session_user AND (pg_has_role(session_user,r.oid,'MEMBER') OR pg_has_role(session_user,r.oid,'SET'))`)).rows).toEqual([]);
  const owners=(await f.db.c.query(`SELECT DISTINCT r.rolname,r.rolcanlogin FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace JOIN pg_roles r ON r.oid=p.proowner WHERE n.nspname=$1 AND p.proname IN ('retention_read_v1','retention_audit_v1')`,[f.db.schema])).rows;
  expect(owners).toHaveLength(1);expect(owners[0].rolcanlogin).toBe(false);
  await expect(f.pool.query(`SET ROLE "${owners[0].rolname}"`)).rejects.toMatchObject({code:'42501'});
  for(const table of ['RetainedEvidence','ReadableRetainedEvidence','DeletionEnvelope','RetentionReadAudit']) {
   for(const sql of [`SELECT * FROM "${table}"`,`COPY "${table}" TO STDOUT`,`COPY (SELECT * FROM "${table}") TO STDOUT`]) await expect(f.pool.query(sql)).rejects.toMatchObject({code:'42501'});
  }
  for(const signature of deletionInternals) {
   expect((await f.pool.query('SELECT has_function_privilege(current_user,$1,\'EXECUTE\') allowed',[signature])).rows[0].allowed,signature).toBe(false);
  }
  expect((await f.pool.query(`SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname=$1 AND p.proname ~ '(decrypt|unwrap|key_release|key_fetch)'`,[f.db.schema])).rows).toEqual([]);
  expect((await f.pool.query(`SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace CROSS JOIN LATERAL aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a WHERE n.nspname=$1 AND p.proname LIKE 'retention_%' AND a.grantee=0 AND a.privilege_type='EXECUTE'`,[f.db.schema])).rows).toEqual([]);
  // Missing real authority is intentionally NOT a decrypt-positive proof.
  for(const call of [()=>unavailableSubjectKeyDeadlineBackend.readiness(),()=>unavailableSubjectKeyDeadlineBackend.current(f.args[0]!,randomUUID())]) await expect(call()).rejects.toThrow('SUBJECT_KEY_DEADLINE_UNAVAILABLE');
 }finally{await f.close();}
});

test('G02-K07 old audit cannot substitute subject/evidence or recover a revoked subject capability',async()=>{
 const f=await fixture();try {
  await expect(f.pool.query(readSql,[f.args[0],randomUUID(),f.args[2]])).rejects.toThrow('COMMITTED_READ_AUDIT_REQUIRED');
  await expect(f.pool.query(readSql,[f.ids.buyer,f.args[1],f.args[2]])).rejects.toThrow('FORBIDDEN');
  await f.db.c.query(`DELETE FROM "${f.db.schema}_jobs".subject_capability WHERE login=$1 AND subject_id=$2`,[f.role,f.args[0]]);
  await expect(f.pool.query(readSql,f.args)).rejects.toThrow('FORBIDDEN');
  await expect(f.pool.query('SELECT retention_audit_v1($1,$2,$3)',[f.args[0],f.args[1],randomUUID()])).rejects.toThrow('FORBIDDEN');
 }finally{await f.close();}
});

test('G02-K03 new audit waiting across cutoff fails without adding committed authorization',async()=>{
 const f=await fixture();const c=await f.pool.connect();try {
  const pid=(await c.query('SELECT pg_backend_pid() pid')).rows[0].pid;
  await f.db.c.query('BEGIN');
  await f.db.c.query('SELECT subject_id FROM "DeletionRecord" WHERE subject_id=$1 FOR UPDATE',[f.args[0]]);
  const pending=c.query('SELECT retention_audit_v1($1,$2,$3)',[f.args[0],f.args[1],randomUUID()]).then(()=>({denied:false,message:''}),error=>({denied:true,message:String(error)}));
  let waiting=false;
  for(let n=0;n<50 && !waiting;n++) {
   waiting=(await f.db.c.query("SELECT wait_event_type='Lock' waiting FROM pg_stat_activity WHERE pid=$1",[pid])).rows[0]?.waiting===true;
   if(!waiting)await f.db.c.query('SELECT pg_sleep(0.01)');
  }
  expect(waiting).toBe(true);
  await f.db.c.query(`SELECT pg_sleep(greatest(0,extract(epoch FROM (purge_at-clock_timestamp())))+0.02) FROM "DeletionRecord" WHERE subject_id=$1`,[f.args[0]]);
  await f.db.c.query('COMMIT');
  expect(await pending).toEqual({denied:true,message:expect.stringContaining('RETAINED_READ_DENIED')});
  expect((await f.db.c.query('SELECT count(*)::int n FROM "RetentionReadAudit" WHERE subject_id=$1',[f.args[0]])).rows[0].n).toBe(1);
 }finally{await f.db.c.query('ROLLBACK');c.release();await f.close();}
});

test('G02-K02 exact microsecond equality denies in an isolated controlled-clock copy of the installed predicate',async()=>{
 const f=await fixture();try {
  const body=(await f.db.c.query("SELECT prosrc FROM pg_proc WHERE oid='retention_cutoff_v1(timestamptz,timestamptz)'::regprocedure")).rows[0].prosrc as string;
  expect(body.split('clock_timestamp()')).toHaveLength(2);
  // Migrator-only contract test, NOT a runtime clock override or authority.
  // Use the exact installed body; change only the observation source.
  await f.db.c.query(`CREATE FUNCTION pg_temp.cutoff_contract_v1(observation timestamptz,subject_deadline timestamptz,evidence_deadline timestamptz) RETURNS boolean LANGUAGE plpgsql AS $contract$${body.replace('clock_timestamp()','observation')}$contract$`);
  const deadline='2030-01-31T00:00:00.123456Z';
  expect((await f.db.c.query(`SELECT pg_temp.cutoff_contract_v1($1::timestamptz-interval '1 microsecond',$1,$1) before,pg_temp.cutoff_contract_v1($1,$1,$1) equal,pg_temp.cutoff_contract_v1($1::timestamptz+interval '1 microsecond',$1,$1) after,pg_temp.cutoff_contract_v1($1,$1::timestamptz+interval '1 second',$1::timestamptz+interval '2 seconds') mismatch,pg_temp.cutoff_contract_v1($1,NULL,$1) missing`,[deadline])).rows[0]).toEqual({before:true,equal:false,after:false,mismatch:false,missing:false});
 }finally{await f.close();}
});

test('G02-K05 named plan reuse and queued retries after cutoff cannot reuse the old audit',async()=>{
 const f=await fixture();const c=await f.pool.connect();try {
  const plan={name:'precutoff_plan',text:readSql,values:f.args};
  expect((await c.query(plan)).rows[0].result.ciphertext).toBe('01');
  await f.db.c.query(`SELECT pg_sleep(greatest(0,extract(epoch FROM (purge_at-clock_timestamp())))+0.02) FROM "DeletionRecord" WHERE subject_id=$1`,[f.args[0]]);
  expect((await f.db.c.query('SELECT clock_timestamp()>=purge_at expired FROM "DeletionRecord" WHERE subject_id=$1',[f.args[0]])).rows[0].expired).toBe(true);
  const attempts=await Promise.all([c.query(plan),c.query(plan)].map(p=>p.then(()=>({denied:false}),e=>({denied:true,code:e.code,message:e.message}))));
  expect(attempts).toEqual([{denied:true,code:'42501',message:'RETAINED_READ_DENIED'},{denied:true,code:'42501',message:'RETAINED_READ_DENIED'}]);
 }finally{c.release();await f.close();}
});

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

// g02-key-access-r1 explicitly supersedes ONLY the old first-delivery assertion.
// Original file/RED assertion is byte-preserved in docs/b8/evidence/archive/.
test('G02-K04 revised boundary permits pre-authorized delayed Sync ciphertext, never a new expired read or key decision',async()=>{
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
  console.log('G02_K04_REVISED_PREAUTHORIZED_CIPHERTEXT_ONLY',result);
  expect(result.rowsAfterSync).toBe(1);
  expect(result.error).toBeNull();
  expect(Object.keys(rows[0]!.result as object).sort()).toEqual(['ciphertext','key_ref','opaque_evidence_id','purge_at','subject_id']);
  expect(result.ciphertext).toBe('01');
  // This is a NON-SECURITY envelope, not proof of encryption or key safety.
  // No key/decrypt implementation exists in this lane. Its real default surface
  // remains unavailable after this read, not a fabricated successful KMS check.
  await expect(unavailableSubjectKeyDeadlineBackend.current(f.args[0]!,randomUUID())).rejects.toThrow('SUBJECT_KEY_DEADLINE_UNAVAILABLE');
  // Same canonical statement, old audit/request, named plan, reconnect and new
  // audit must each re-evaluate the current clock rather than reuse admission.
  await expect(c.query(readSql,f.args)).rejects.toThrow('RETAINED_READ_DENIED');
  await expect(c.query({name:'expired_named',text:readSql,values:f.args})).rejects.toThrow('RETAINED_READ_DENIED');
  await expect(f.pool.query(readSql,f.args)).rejects.toThrow('RETAINED_READ_DENIED');
  await expect(f.pool.query('SELECT retention_audit_v1($1,$2,$3)',[f.args[0],f.args[1],randomUUID()])).rejects.toThrow('RETAINED_READ_DENIED');
 }finally{
  if(connection && !synchronized)connection.sync();
  connection?.stream.off('data',countBytes);
  await c.end();await f.close();
 }
});
