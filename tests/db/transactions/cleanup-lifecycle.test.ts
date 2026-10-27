import { randomUUID } from 'node:crypto';
import { expect,test,vi } from 'vitest';
vi.mock('server-only',()=>({}));
import { executeGuarded } from '../../../src/server/transactions/kernel';
import { runtimeFixture } from './runtime-fixture';
import { cleanupDefinition } from './cleanup-definition';

type F=Awaited<ReturnType<typeof runtimeFixture>>;
async function fixture() {
  const f=await runtimeFixture();
  await f.db.c.query('BEGIN');
  await f.db.c.query('ALTER TABLE "User" DISABLE TRIGGER guard_admit');
  await f.db.c.query('UPDATE "User" SET disabled_at=now() WHERE id=$1',[f.ids.buyer]);
  await f.db.c.query('SET CONSTRAINTS ALL IMMEDIATE');
  await f.db.c.query('ALTER TABLE "User" ENABLE TRIGGER guard_admit');
  await f.db.c.query(`INSERT INTO "${f.db.schema}_guard".command VALUES ($1,'CleanupFixture.v1','DISABLE_CLEANUP',1)`,[f.role]);
  await f.db.c.query(`INSERT INTO "${f.db.schema}_jobs".subject_capability VALUES ($1,$2)`,[f.role,f.ids.buyer]);
  await f.db.c.query('COMMIT');
  // Read-only fixture probe for this connection's otherwise-private uncommitted
  // context. No membership/ticket/phase mutation or production helper grant.
  await f.db.c.query(`CREATE FUNCTION "${f.db.schema}_trace".current_phase() RETURNS TABLE(phase text,effects integer,fresh_receipt text) LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$ SELECT phase,effects,fresh_receipt::text FROM "${f.db.schema}_guard".context WHERE xid=pg_catalog.pg_current_xact_id() AND backend=pg_catalog.pg_backend_pid() AND login=session_user $$`);
  await f.db.c.query(`REVOKE ALL ON FUNCTION "${f.db.schema}_trace".current_phase() FROM PUBLIC`);
  await f.db.c.query(`GRANT USAGE ON SCHEMA "${f.db.schema}_trace" TO "${f.role}"`);
  await f.db.c.query(`GRANT EXECUTE ON FUNCTION "${f.db.schema}_trace".current_phase() TO "${f.role}"`);
  return f;
}
async function enter(f:F,id:string,key='manual') {
  return (await f.a.query('SELECT enter_cleanup_v1($1,$2,$3,$4,$5,$6,$7,$8,$9) principal',['CleanupFixture.v1',f.ids.buyer,f.ids.reservation,f.ids.seller,f.ids.buyer,f.ids.variant,key,'f'.repeat(64),id])).rows[0].principal as string;
}
async function context(f:F) {
  return (await f.a.query(`SELECT * FROM "${f.db.schema}_trace".current_phase()`)).rows;
}
// Independent session probes actual row/advisory locks. NOWAIT failure aborts
// ONLY the observer subtransaction; no timing inference or privileged runtime.
async function locks(f:F,userHeld:boolean,scopeHeld:boolean) {
  const probes=[['User','id=$1',[f.ids.buyer],userHeld],['User','id=$1',[f.ids.seller],false],['StockVersion','user_id=$1 AND variant_id=$2',[f.ids.seller,f.ids.variant],scopeHeld],['Listing','id=$1',[f.ids.listing],scopeHeld],['Reservation','id=$1',[f.ids.reservation],scopeHeld],['Lot','id=$1',[f.ids.lot],scopeHeld]] as const;
  for(const [table,where,args,held] of probes) {
    await f.db.c.query('BEGIN');
    try {
      const query=f.db.c.query(`SELECT 1 FROM "${table}" WHERE ${where} FOR UPDATE NOWAIT`,[...args]);
      if(held)await expect(query).rejects.toMatchObject({code:'55P03'});
      else expect((await query).rowCount).toBe(1);
    }finally{await f.db.c.query('ROLLBACK');}
  }
  await f.db.c.query('BEGIN');
  expect((await f.db.c.query('SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) acquired',[`${f.ids.seller}:${f.ids.variant}`])).rows[0].acquired).toBe(!scopeHeld);
  await f.db.c.query('ROLLBACK');
}
async function effects(f:F,id:string,principal:string) {
  expect((await f.a.query(`UPDATE "Reservation" SET status='CANCELLED',cancellation_reason='DISABLED_PARTY',version=version+1 WHERE id=$1`,[f.ids.reservation])).rowCount).toBe(1);
  expect((await f.a.query('UPDATE "StockVersion" SET version=version+1 WHERE user_id=$1 AND variant_id=$2',[f.ids.seller,f.ids.variant])).rowCount).toBe(1);
  expect((await f.a.query(`INSERT INTO "Outbox" VALUES ($1,'Cancelled','{}','Reservation',$2,0,'PENDING',0)`,[id,f.ids.reservation])).rowCount).toBe(1);
  return async()=>expect((await f.a.query(`INSERT INTO "MutationReceipt"(id,principal_id,command,client_key,payload_hash,resource_kind,resource_id,result_version,outcome) VALUES ($1,$2,'CleanupFixture.v1','manual',$3,'Reservation',$4,1,'CANCELLED')`,[id,principal,'f'.repeat(64),f.ids.reservation])).rowCount).toBe(1);
}

test('cleanup before-entry/AUTH/READY/effect/fresh-receipt/SEALED rollback has exactly corresponding User, stock, advisory and row locks',async()=>{
  const f=await fixture();try {
    const id=randomUUID();
    await f.a.query('BEGIN');await f.a.query('SAVEPOINT entry');
    let principal=await enter(f,id);expect((await context(f))[0].phase).toBe('AUTH_LOCKED');await locks(f,true,false);
    await f.a.query('ROLLBACK TO entry');expect(await context(f)).toEqual([]);await locks(f,false,false);
    principal=await enter(f,id);await f.a.query('SAVEPOINT auth');
    await f.a.query('SELECT prepare_write_v1()');expect((await context(f))[0].phase).toBe('READY');await locks(f,true,true);
    await f.a.query('ROLLBACK TO auth');expect((await context(f))[0].phase).toBe('AUTH_LOCKED');await locks(f,true,false);
    await f.a.query('SELECT prepare_write_v1()');await f.a.query('SAVEPOINT ready');
    // A concurrent backend with the SAME actual LOGIN cannot borrow A's READY
    // context even when it knows A's proposed receipt UUID.
    await expect(f.b.query('SELECT prepare_write_v1()')).rejects.toMatchObject({code:'42501',message:'mutation phase denied'});
    await expect(f.b.query('SELECT seal_write_v1($1)',[id])).rejects.toMatchObject({code:'42501',message:'mutation phase denied'});
    await expect(f.b.query(`INSERT INTO "${f.db.schema}_guard".ticket VALUES (pg_current_xact_id(),'StockVersion','INSERT','{}')`)).rejects.toMatchObject({code:'42501'});
    const receipt=await effects(f,id,principal);await f.a.query('SAVEPOINT effect');
    expect((await context(f))[0]).toMatchObject({phase:'READY',fresh_receipt:null});await locks(f,true,true);
    await receipt();expect((await context(f))[0].fresh_receipt).toBe(id);await f.a.query('SAVEPOINT fresh');
    await f.a.query('SELECT seal_write_v1($1)',[id]);expect((await context(f))[0].phase).toBe('SEALED');await locks(f,true,true);
    await f.a.query('SAVEPOINT sealed');await f.a.query('SET CONSTRAINTS ALL DEFERRED');
    await expect(f.a.query('UPDATE "StockVersion" SET version=version+1 WHERE user_id=$1 AND variant_id=$2',[f.ids.seller,f.ids.variant])).rejects.toMatchObject({code:'42501'});
    await f.a.query('ROLLBACK TO sealed');await f.a.query('ROLLBACK TO fresh');expect((await context(f))[0]).toMatchObject({phase:'READY',fresh_receipt:id});await locks(f,true,true);
    await f.a.query('ROLLBACK TO effect');expect((await context(f))[0]).toMatchObject({phase:'READY',fresh_receipt:null});await locks(f,true,true);
    await f.a.query('SAVEPOINT no_receipt');await expect(f.a.query('SELECT seal_cleanup_v1($1)',[id])).rejects.toMatchObject({code:'42501'});await f.a.query('ROLLBACK TO no_receipt');
    await f.a.query('ROLLBACK TO ready');expect((await context(f))[0]).toMatchObject({phase:'READY',effects:0,fresh_receipt:null});await locks(f,true,true);
    expect((await f.a.query('SELECT status,version FROM "Reservation" WHERE id=$1',[f.ids.reservation])).rows).toEqual([{status:'PENDING',version:0}]);
    await f.a.query('ROLLBACK');expect(await context(f)).toEqual([]);await locks(f,false,false);
    console.info('CLEANUP_LOCK_CORRESPONDENCE',JSON.stringify({phases:['before-entry','AUTH_LOCKED','READY','effect','fresh-receipt','SEALED'],independent_row_probes:6,advisory_probe:true}));
  }finally{await f.a.query('ROLLBACK');await f.close();}
});

test('cleanup ON CONFLICT historical receipt produces zero fresh facts and cannot seal reached cancellation effects',async()=>{
  const f=await fixture();try {
    const historical=f.ids.receipt;
    await f.a.query('BEGIN');const principal=await enter(f,historical);
    await f.a.query('SELECT prepare_write_v1()');
    await effects(f,historical,principal);
    const inserted=await f.a.query(`INSERT INTO "MutationReceipt"(id,principal_id,command,client_key,payload_hash,resource_kind,resource_id,result_version,outcome) VALUES ($1,$2,'CleanupFixture.v1','manual',$3,'Reservation',$4,1,'CANCELLED') ON CONFLICT(id) DO NOTHING`,[historical,principal,'f'.repeat(64),f.ids.reservation]);
    expect(inserted.rowCount).toBe(0);expect((await context(f))[0]).toMatchObject({phase:'READY',fresh_receipt:null});
    await f.a.query('SAVEPOINT no_fresh');await expect(f.a.query('SELECT seal_write_v1($1)',[historical])).rejects.toMatchObject({code:'42501',message:'fresh cleanup receipt required'});await f.a.query('ROLLBACK TO no_fresh');
    await expect(f.a.query('COMMIT')).rejects.toMatchObject({code:'42501'});
    expect((await f.a.query('SELECT status,version FROM "Reservation" WHERE id=$1',[f.ids.reservation])).rows).toEqual([{status:'PENDING',version:0}]);
    expect((await f.a.query('SELECT version FROM "StockVersion" WHERE user_id=$1',[f.ids.seller])).rows).toEqual([{version:0}]);
    expect((await f.a.query('SELECT count(*)::int n FROM "Outbox" WHERE id=$1',[historical])).rows[0].n).toBe(0);
  }finally{await f.a.query('ROLLBACK');await f.close();}
});

test('cleanup recovery is read-only, rollback restores AUTH; new transaction/backend and SET ROLE cannot reuse authority',async()=>{
  const f=await fixture();try {
    const accepted=await executeGuarded(f.runtime,cleanupDefinition(f,f.ids.buyer),'historical',{value:1});
    // Exact historical hash for genuine recovery; no migrator context forgery.
    const hash=(await f.a.query('SELECT payload_hash FROM "MutationReceipt" WHERE id=$1',[accepted.receipt_id])).rows[0].payload_hash;
    const id=randomUUID();
    await f.a.query('BEGIN');
    await f.a.query('SELECT enter_cleanup_v1($1,$2,$3,$4,$5,$6,$7,$8,$9)',['CleanupFixture.v1',f.ids.buyer,f.ids.reservation,f.ids.seller,f.ids.buyer,f.ids.variant,'historical',hash,id]);
    await f.a.query('SAVEPOINT auth');await f.a.query('SELECT finish_recovery_v1($1)',[accepted.receipt_id]);
    expect((await context(f))[0]).toMatchObject({phase:'RECOVERED',effects:0,fresh_receipt:null});await locks(f,true,false);
    await f.a.query('SAVEPOINT recovered');await f.a.query('SET CONSTRAINTS ALL DEFERRED');
    await expect(f.a.query('UPDATE "StockVersion" SET version=version+1 WHERE user_id=$1 AND variant_id=$2',[f.ids.seller,f.ids.variant])).rejects.toMatchObject({code:'42501'});
    await f.a.query('ROLLBACK TO recovered');await f.a.query('ROLLBACK TO auth');expect((await context(f))[0].phase).toBe('AUTH_LOCKED');await locks(f,true,false);
    await f.a.query('SELECT finish_recovery_v1($1)',[accepted.receipt_id]);await f.a.query('COMMIT');
    await f.a.query('BEGIN');await expect(f.a.query('SELECT prepare_write_v1()')).rejects.toMatchObject({code:'42501'});await f.a.query('ROLLBACK');
    await expect(f.b.query('SELECT seal_cleanup_v1($1)',[accepted.receipt_id])).rejects.toMatchObject({code:'42501'});
    for(const owner of [f.guard,f.jobOwner,...Object.values(f.validators)])await expect(f.b.query(`SET ROLE "${owner}"`)).rejects.toMatchObject({code:'42501'});
    await expect(f.b.query(`SET SESSION AUTHORIZATION "${f.owner}"`)).rejects.toMatchObject({code:'42501'});
    expect((await f.a.query('SELECT session_user,current_user')).rows).toEqual([{session_user:f.role,current_user:f.role}]);
    expect((await f.a.query('SELECT version FROM "StockVersion" WHERE user_id=$1',[f.ids.seller])).rows).toEqual([{version:1}]);
  }finally{await f.a.query('ROLLBACK');await f.close();}
});
