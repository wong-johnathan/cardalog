import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type pg from "pg";
import { expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { executeGuarded, payloadHash } from "../../../src/server/transactions/kernel";
import type { Tx } from "../../../src/server/transactions/locks";
import { runtimeFixture } from "./runtime-fixture";

type F = Awaited<ReturnType<typeof runtimeFixture>>;
const hash = "c".repeat(64);

it("exact principal and absent zero-stock bootstrap is transactional; no live internal ticket escapes",async()=>{
  const f=await runtimeFixture({freshOwner:true});
  try {
    await beginReady(f,f.a);
    await expect(f.a.query("COMMIT")).rejects.toMatchObject({code:"42501"}); await f.a.query("ROLLBACK");
    expect((await f.db.c.query('SELECT count(*)::int n FROM "StockVersion" WHERE user_id=$1',[f.ids.seller])).rows[0].n).toBe(0);
    expect((await f.db.c.query('SELECT count(*)::int n FROM "MutationPrincipal" WHERE user_id=$1',[f.ids.seller])).rows[0].n).toBe(0);
    await executeGuarded(f.runtime,f.definition,"fresh-owner",{value:0});
    expect((await f.db.c.query('SELECT version FROM "StockVersion" WHERE user_id=$1',[f.ids.seller])).rows[0].version).toBe(0);
    expect((await f.db.c.query('SELECT count(*)::int n FROM "MutationPrincipal" WHERE user_id=$1',[f.ids.seller])).rows[0].n).toBe(1);
    expect((await f.db.c.query(`SELECT count(*)::int n FROM "${f.db.schema}_guard".ticket`)).rows[0].n).toBe(0);
    await f.db.c.query(`GRANT INSERT ON "StockVersion","MutationPrincipal" TO "${f.role}"`);
    await expect(f.a.query('INSERT INTO "StockVersion" VALUES ($1,$2,0) ON CONFLICT DO NOTHING',[f.ids.seller,f.ids.variant])).rejects.toMatchObject({code:"42501"});
    await expect(f.a.query('INSERT INTO "MutationPrincipal" VALUES ($1,\'USER\',$2,NULL) ON CONFLICT DO NOTHING',[randomUUID(),f.ids.seller])).rejects.toMatchObject({code:"42501"});
  } finally {await f.a.query("ROLLBACK");await f.close();}
});
async function enter(f: F, c: pg.Client, id: string, key = id) {
  return (await c.query('SELECT enter_auth_v1(\'OfferFixture.v1\',$1,$2,$1,$3,$4,$5,$6) principal', [f.ids.seller,f.session,f.ids.variant,key,hash,id])).rows[0].principal as string;
}
async function offer(f: F, c: pg.Client, id: string, quantity: number) {
  await c.query('INSERT INTO "Listing"(id,seller_id,variant_id,condition,quantity,unit_price_cents,status) VALUES ($1,$2,$3,\'NM\',$4,150,\'ACTIVE\')', [id,f.ids.seller,f.ids.variant,quantity]);
  await c.query('UPDATE "StockVersion" SET version=version+1 WHERE user_id=$1 AND variant_id=$2', [f.ids.seller,f.ids.variant]);
}
async function receipt(c: pg.Client, id: string, principal: string, key=id) {
  await c.query('INSERT INTO "MutationReceipt"(id,principal_id,command,client_key,payload_hash,resource_kind,resource_id,result_version,outcome) VALUES ($1,$2,\'OfferFixture.v1\',$3,$4,\'Listing\',$1,0,\'ACCEPTED\')',[id,principal,key,hash]);
}
async function beginReady(f: F, c: pg.Client, id=randomUUID()) {
  await c.query("BEGIN"); const principal=await enter(f,c,id); await c.query("SELECT prepare_write_v1()"); return { id,principal };
}
async function waiting(f: F, pid: number) {
  for (let n=0;n<100;n++) {
    if ((await f.db.c.query("SELECT cardinality(pg_blocking_pids($1))>0 waiting",[pid])).rows[0].waiting) return;
    await delay(10);
  }
  throw new Error("entry did not visibly block");
}

for (const immediate of [false,true]) for (const quantity of [1,2]) {
  it(`admitted same-seller sessions serialize q${quantity}, early immediate=${immediate}`, async () => {
    const f=await runtimeFixture();
    try {
      await f.a.query("BEGIN"); await f.b.query("BEGIN");
      if (immediate) { await f.a.query("SET CONSTRAINTS ALL IMMEDIATE"); await f.b.query("SET CONSTRAINTS ALL IMMEDIATE"); }
      const a=randomUUID(), b=randomUUID(); const pa=await enter(f,f.a,a);
      await f.a.query("SELECT prepare_write_v1()"); await offer(f,f.a,a,quantity); await receipt(f.a,a,pa);
      await f.a.query("SELECT seal_write_v1($1)",[a]);
      const pid=(await f.b.query("SELECT pg_backend_pid() pid")).rows[0].pid as number;
      const second=enter(f,f.b,b).then((principal)=>({principal,error:null}), (error:unknown)=>({principal:null,error}));
      await waiting(f,pid); await f.a.query("COMMIT");
      const admission=await second; if (admission.error) throw admission.error;
      await f.b.query("SELECT prepare_write_v1()");
      const finish=async()=> { await offer(f,f.b,b,quantity); await receipt(f.b,b,admission.principal!); await f.b.query("SELECT seal_write_v1($1)",[b]); await f.b.query("COMMIT"); };
      if (quantity===1) await finish(); else await expect(finish()).rejects.toMatchObject({code:"23514"});
      await f.b.query("ROLLBACK");
      const sums=(await f.db.c.query('SELECT (SELECT sum(quantity)::int FROM "Listing" WHERE status=\'ACTIVE\') offered,(SELECT sum(quantity)::int FROM "Reservation" WHERE status=\'PENDING\') pinned,(SELECT sum(quantity)::int FROM "Lot") owned')).rows[0];
      expect(sums).toEqual({offered:2,pinned:2,owned:5});
    } finally { await f.a.query("ROLLBACK"); await f.b.query("ROLLBACK"); await f.close(); }
  });
}

it("actual executeGuarded listing mutation/recovery uses fresh receipt, current authorization and unchanged request hash", async () => {
  const f=await runtimeFixture();
  try {
    let fresh=true; let authorized=true;
    const definition={...f.definition, command:"OfferFixture.v1", authorize:async()=>{if(!authorized) throw new Error("FORBIDDEN");}, validateNew:async()=>{if(!fresh) throw new Error("PREVIEW_STALE");},
      mutate:async(tx:Tx,id:string)=>{
        await tx.$executeRawUnsafe('INSERT INTO "Listing"(id,seller_id,variant_id,condition,quantity,unit_price_cents,status) VALUES ($1::uuid,$2::uuid,$3::uuid,\'NM\',1,150,\'ACTIVE\')',id,f.ids.seller,f.ids.variant);
        await tx.$executeRawUnsafe('UPDATE "StockVersion" SET version=version+1 WHERE user_id=$1::uuid AND variant_id=$2::uuid',f.ids.seller,f.ids.variant);
        return {resource_kind:"Listing",resource_id:id,result_version:0,outcome:"ACCEPTED"};
      },project:async(tx:Tx,accepted:{resource_id:string})=>(await tx.$queryRawUnsafe<{quantity:number}[]>('SELECT quantity FROM "Listing" WHERE id=$1::uuid',accepted.resource_id))[0]!,
    };
    const first=await executeGuarded(f.runtime,definition,"once",{value:1}); fresh=false;
    expect((await executeGuarded(f.runtime,definition,"once",{value:1})).receipt_id).toBe(first.receipt_id);
    await expect(executeGuarded(f.runtime,definition,"once",{value:2})).rejects.toThrow("IDEMPOTENCY_CONFLICT");
    authorized=false; await expect(executeGuarded(f.runtime,definition,"once",{value:1})).rejects.toThrow("FORBIDDEN");
    const phases=(await f.db.c.query(`SELECT phase FROM "${f.db.schema}_guard".context ORDER BY phase`)).rows.map((r)=>r.phase);
    expect(phases).toEqual(["RECOVERED","SEALED"]);
    expect((await f.db.c.query('SELECT payload_hash FROM "MutationReceipt" WHERE id=$1',[first.receipt_id])).rows[0].payload_hash).toBe(payloadHash(definition.command,{value:1}));
  } finally { await f.close(); }
});

it("admitted existing Listing UPDATE commits with exact stock version; wrong stock/identity/version updates deny",async()=>{
  const f=await runtimeFixture();
  try {
    await beginReady(f,f.a);
    for(const sql of [
      'UPDATE "StockVersion" SET version=0 WHERE user_id=\''+f.ids.seller+'\'',
      'UPDATE "StockVersion" SET version=version+1 WHERE user_id=\''+f.ids.buyer+'\'',
      'UPDATE "Listing" SET variant_id=\''+randomUUID()+'\' WHERE id=\''+f.ids.listing+'\'',
    ]) {await f.a.query("SAVEPOINT s");await expect(f.a.query(sql)).rejects.toMatchObject({code:"42501"});await f.a.query("ROLLBACK TO s");}
    await f.a.query("ROLLBACK");
    const definition={...f.definition,command:"OfferFixture.v1",mutate:async(tx:Tx)=>{
      await tx.$executeRawUnsafe('UPDATE "Listing" SET quantity=1,version=version+1 WHERE id=$1::uuid',f.ids.listing);
      await tx.$executeRawUnsafe('UPDATE "StockVersion" SET version=version+1 WHERE user_id=$1::uuid AND variant_id=$2::uuid',f.ids.seller,f.ids.variant);
      return {resource_kind:"Listing",resource_id:f.ids.listing,result_version:1,outcome:"ACCEPTED"};
    },project:async()=>({exists:true})};
    const result=await executeGuarded(f.runtime,definition,"update-existing",{value:1});
    expect(result.accepted.resource_id).toBe(f.ids.listing);
    expect((await f.db.c.query('SELECT quantity,version FROM "Listing" WHERE id=$1',[f.ids.listing])).rows[0]).toEqual({quantity:1,version:1});
  }finally{await f.a.query("ROLLBACK");await f.close();}
});

it("omitted seal/early lifecycle check cannot commit effects or bootstrap",async()=>{
  const f=await runtimeFixture();
  try {
    const {id}=await beginReady(f,f.a); await offer(f,f.a,id,1);
    await expect(f.a.query("COMMIT")).rejects.toMatchObject({code:"42501"}); await f.a.query("ROLLBACK");
    expect((await f.db.c.query('SELECT count(*)::int n FROM "Listing" WHERE id=$1',[id])).rows[0].n).toBe(0);
    await beginReady(f,f.a);
    await expect(f.a.query("SET CONSTRAINTS ALL IMMEDIATE")).rejects.toMatchObject({code:"42501"});
  } finally {await f.a.query("ROLLBACK");await f.close();}
});

it("sealed and recovered phases deny writes even after re-DEFER; historical receipt cannot seal new effects",async()=>{
  const f=await runtimeFixture();
  try {
    const {id,principal}=await beginReady(f,f.a); await offer(f,f.a,id,1); await receipt(f.a,id,principal);
    await f.a.query("SELECT seal_write_v1($1)",[id]); await f.a.query("SET CONSTRAINTS ALL DEFERRED"); await f.a.query("SAVEPOINT sealed");
    await expect(f.a.query('UPDATE "Listing" SET note=\'bad\' WHERE id=$1',[id])).rejects.toMatchObject({code:"42501"});
    await f.a.query("ROLLBACK TO sealed"); await f.a.query("COMMIT");
    await f.a.query("BEGIN"); await enter(f,f.a,randomUUID(),id); await f.a.query("SELECT finish_recovery_v1($1)",[id]);
    await f.a.query("SET CONSTRAINTS ALL DEFERRED");
    await expect(f.a.query('DELETE FROM "Listing" WHERE id=$1',[id])).rejects.toMatchObject({code:"42501"}); await f.a.query("ROLLBACK");
    const next=await beginReady(f,f.a); await offer(f,f.a,next.id,1);
    await expect(f.a.query("SELECT seal_write_v1($1)",[id])).rejects.toMatchObject({code:"42501"});
  } finally {await f.a.query("ROLLBACK");await f.close();}
});

it("ON CONFLICT no-insert cannot mint a fresh receipt; missing version/effect cannot seal",async()=>{
  const f=await runtimeFixture();
  try {
    await f.a.query("BEGIN"); const id=f.ids.receipt,key="no-insert"; const principal=await enter(f,f.a,id,key);
    await f.a.query("SELECT prepare_write_v1()"); await offer(f,f.a,id,1);
    const attempted=await f.a.query('INSERT INTO "MutationReceipt"(id,principal_id,command,client_key,payload_hash,resource_kind,resource_id,result_version,outcome) VALUES ($1,$2,\'OfferFixture.v1\',$3,$4,\'Listing\',$1,0,\'ACCEPTED\') ON CONFLICT DO NOTHING',[id,principal,key,hash]);
    expect(attempted.rowCount).toBe(0);
    await expect(f.a.query("SELECT seal_write_v1($1)",[id])).rejects.toMatchObject({code:"42501"});
    await f.a.query("ROLLBACK");
    const next=await beginReady(f,f.a);
    await f.a.query('UPDATE "StockVersion" SET version=version+1 WHERE user_id=$1 AND variant_id=$2',[f.ids.seller,f.ids.variant]);
    await f.a.query('INSERT INTO "MutationReceipt"(id,principal_id,command,client_key,payload_hash,resource_kind,resource_id,result_version,outcome) VALUES ($1::uuid,$2::uuid,\'OfferFixture.v1\',$1::text,$3,\'Listing\',$4::uuid,0,\'ACCEPTED\')',[next.id,next.principal,hash,f.ids.listing]);
    await expect(f.a.query("SELECT seal_write_v1($1)",[next.id])).rejects.toMatchObject({code:"23514"});
  } finally {await f.a.query("ROLLBACK");await f.close();}
});

it("scope admits only OLD+NEW serialized identities; grants do not open unsupported tables/commands",async()=>{
  const f=await runtimeFixture();
  try {
    const {id}=await beginReady(f,f.a);
    for (const sql of ['UPDATE "Listing" SET seller_id=\''+f.ids.buyer+'\' WHERE id=\''+f.ids.listing+'\'', 'UPDATE "Listing" SET id=\''+id+'\' WHERE id=\''+f.ids.listing+'\'', 'DELETE FROM "Listing" WHERE id=\''+f.ids.listing+'\'']) {
      await f.a.query("SAVEPOINT s");
      await expect(f.a.query(sql)).rejects.toMatchObject({code:"42501"}); await f.a.query("ROLLBACK TO s");
    }
    // Even accidentally granted DML remains behind the all-table deny gate.
    await f.db.c.query(`GRANT INSERT ON "Session" TO "${f.role}"`);
    await f.a.query("SAVEPOINT s");
    await expect(f.a.query('INSERT INTO "Session" VALUES ($1::uuid,$2::uuid,$1::text,now()+interval \'1 hour\',NULL)',[randomUUID(),f.ids.seller])).rejects.toMatchObject({code:"42501"}); await f.a.query("ROLLBACK TO s");
    await expect(enter(f,f.a,randomUUID())).rejects.toMatchObject({code:"42501"}); await f.a.query("ROLLBACK");
    await expect(f.a.query('SELECT enter_auth_v1(\'Unknown.v1\',$1,$2,$1,$3,\'unknown\',$4,$5)',[f.ids.seller,f.session,f.ids.variant,hash,randomUUID()])).rejects.toMatchObject({code:"42501"});
  } finally {await f.a.query("ROLLBACK");await f.close();}
});

it("runtime cannot forge context/tickets/helper identity through GUC, temp shadowing or owner role",async()=>{
  const f=await runtimeFixture();
  try {
    const g=`"${f.db.schema}_guard"`;
    for(const sql of [`INSERT INTO ${g}.command VALUES (session_user,'Fake.v1','LISTING',1)`,`SELECT * FROM ${g}.context`,`SELECT ${g}.admit_v1()`,`SELECT ${g}.fresh_receipt_v1()`,`SET ROLE "${f.guard}"`,...Object.values(f.validators).map((r)=>`SET ROLE "${r}"`)]) await expect(f.a.query(sql)).rejects.toMatchObject({code:"42501"});
    await f.a.query("SET cardalog.guard_phase='READY'");
    await f.a.query('CREATE TEMP TABLE context(xid xid8,phase text)');
    await expect(f.a.query('UPDATE "Listing" SET note=\'bad\' WHERE id=$1',[f.ids.listing])).rejects.toMatchObject({code:"42501"});
    const unguarded=(await f.db.c.query(`SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=$1 AND c.relkind='r' AND NOT EXISTS(SELECT 1 FROM pg_trigger t WHERE t.tgrelid=c.oid AND t.tgname='guard_admit' AND t.tgenabled='O' AND NOT t.tgdeferrable)`,[f.db.schema])).rows;
    // ProviderApproval is the one explicitly migrator-owned, non-runtime
    // authorization table. Its authority is closed by column/table ACLs, not
    // by a runtime mutation recipe. Continue to require every other table's
    // immediate guard and prove the exception against a populated row.
    expect(unguarded).toEqual([{relname:'ProviderApproval'}]);
    await f.db.c.query(`INSERT INTO "ProviderApproval"(game_code,source,approval_ref,approved_at,enabled) VALUES('MTG','TCGCSV','Authored test approval only',now(),true)`);
    await f.db.c.query(`GRANT SELECT(game_code,source,enabled,approved_at) ON "ProviderApproval" TO "${f.role}"`);
    expect((await f.a.query(`SELECT game_code,source,enabled FROM "ProviderApproval"`)).rows).toEqual([{game_code:'MTG',source:'TCGCSV',enabled:true}]);
    for(const sql of [
      `SELECT approval_ref FROM "ProviderApproval"`,
      `INSERT INTO "ProviderApproval"(game_code,source,approval_ref,approved_at,enabled) VALUES('POKEMON','TCGCSV','Unauthorized runtime fixture',now(),true)`,
      `UPDATE "ProviderApproval" SET enabled=false WHERE game_code='MTG' AND source='TCGCSV'`,
      `DELETE FROM "ProviderApproval" WHERE game_code='MTG' AND source='TCGCSV'`,
    ]) await expect(f.a.query(sql)).rejects.toMatchObject({code:'42501'});
    expect((await f.db.c.query(`SELECT game_code,source,approval_ref,enabled FROM "ProviderApproval"`)).rows).toEqual([{game_code:'MTG',source:'TCGCSV',approval_ref:'Authored test approval only',enabled:true}]);
  } finally {await f.close();}
});

for(const isolation of ["READ UNCOMMITTED","REPEATABLE READ","SERIALIZABLE"]) it(`authoritative entry denies already-established ${isolation}`,async()=>{
  const f=await runtimeFixture();
  try {
    await f.a.query(`BEGIN ISOLATION LEVEL ${isolation}`); await f.a.query('SELECT count(*) FROM "Listing"');
    await expect(enter(f,f.a,randomUUID())).rejects.toMatchObject({code:"0A000"}); await f.a.query("ROLLBACK");
    expect((await f.db.c.query(`SELECT count(*)::int n FROM "${f.db.schema}_guard".context`)).rows[0].n).toBe(0);
  } finally {await f.a.query("ROLLBACK");await f.close();}
});

it("savepoints before entry and after READY/effect/receipt/seal roll authority and facts back with locks",async()=>{
  const f=await runtimeFixture();
  try {
    await f.a.query("BEGIN"); await f.a.query("SAVEPOINT before_entry"); await enter(f,f.a,randomUUID());
    await f.a.query("ROLLBACK TO before_entry");
    const id=randomUUID(),principal=await enter(f,f.a,id); await f.a.query("SAVEPOINT auth"); await f.a.query("SELECT prepare_write_v1()");
    await f.a.query("ROLLBACK TO auth"); await expect(f.a.query('UPDATE "Listing" SET note=\'bad\' WHERE id=$1',[f.ids.listing])).rejects.toMatchObject({code:"42501"});
    await f.a.query("ROLLBACK TO auth"); await f.a.query("SELECT prepare_write_v1()"); await f.a.query("SAVEPOINT ready");
    await offer(f,f.a,id,1); await f.a.query("ROLLBACK TO ready"); await offer(f,f.a,id,1); await f.a.query("SAVEPOINT effect");
    await receipt(f.a,id,principal); await f.a.query("ROLLBACK TO effect"); await receipt(f.a,id,principal); await f.a.query("SAVEPOINT receipt");
    await f.a.query("SELECT seal_write_v1($1)",[id]); await f.a.query("ROLLBACK TO receipt");
    await f.a.query('UPDATE "Listing" SET note=\'still-ready\' WHERE id=$1',[id]); await f.a.query("SELECT seal_write_v1($1)",[id]); await f.a.query("COMMIT");
    expect((await f.db.c.query('SELECT note FROM "Listing" WHERE id=$1',[id])).rows[0].note).toBe("still-ready");
    expect((await f.db.c.query(`SELECT count(*)::int n FROM "${f.db.schema}_guard".ticket`)).rows[0].n).toBe(0);
  } finally {await f.a.query("ROLLBACK");await f.close();}
});
