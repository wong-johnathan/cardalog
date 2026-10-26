import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { executeGuarded } from "../../../src/server/transactions/kernel";
import type { Tx } from "../../../src/server/transactions/locks";
import { runtimeFixture } from "./runtime-fixture";
import { completionFixture } from "../schema/completion-fixture";

export function completeDefinition(f: Awaited<ReturnType<typeof runtimeFixture>>) {
  return { ...f.definition, command:"CompleteFixture.v1",
    discover:async()=>({kind:"COMPLETE" as const,seller:f.ids.seller,buyer:f.ids.buyer,variant:f.ids.variant,listing_ids:[f.ids.listing],reservation_ids:[f.ids.reservation],lot_ids:[f.ids.lot]}),
    mutate:async(tx:Tx,id:string)=>{
      await completionFixture({query:(sql,params)=>tx.$executeRawUnsafe(sql,...params)},f.ids,undefined,id);
      await tx.$executeRawUnsafe('UPDATE "StockVersion" SET version=version+1 WHERE variant_id=$1::uuid',f.ids.variant);
      await tx.$executeRawUnsafe('INSERT INTO "Outbox" VALUES ($1::uuid,\'Completed\',\'{}\',\'Reservation\',$2::uuid,0,\'PENDING\',0)',id,f.ids.reservation);
      return {resource_kind:"Reservation",resource_id:f.ids.reservation,result_version:1,outcome:"COMPLETED"};
    },
    project:async(tx:Tx)=>{
      const rows=await tx.$queryRawUnsafe<{status:string}[]>('SELECT status FROM "Reservation" WHERE id=$1::uuid',f.ids.reservation);
      return {status:rows[0]!.status};
    },
  };
}
it.each([false,true])("restricted COMPLETE commits pinned terminal bundle and recovers before expired preview (absent buyer stock=%s)",async(absentBuyerStock)=>{
  const f=await runtimeFixture({absentBuyerStock});
  try {
    const d=completeDefinition(f);
    const first=await executeGuarded(f.runtime,d,"complete",{value:0});
    expect(first.current).toEqual({status:"COMPLETED"});
    expect((await executeGuarded(f.runtime,{...d,validateNew:async()=>{throw new Error("PREVIEW_STALE");}},"complete",{value:0})).receipt_id).toBe(first.receipt_id);
    expect((await f.db.c.query('SELECT quantity FROM "Lot" WHERE id=$1',[f.ids.lot])).rows[0].quantity).toBe(3);
    expect((await f.db.c.query('SELECT quantity,unit_cost_cents::text FROM "Lot" WHERE source_tx_id IS NOT NULL')).rows).toEqual([{quantity:2,unit_cost_cents:"150"}]);
    for(const t of ["Transfer","SaleAllocation","LedgerEntry","Outbox"]) expect((await f.db.c.query(`SELECT count(*)::int n FROM "${t}"`)).rows[0].n).toBe(1);
    expect((await f.db.c.query('SELECT version FROM "StockVersion"')).rows.map(r=>r.version)).toEqual([1,1]);
  } finally {await f.close();}
});

it("COMPLETE raw/no-entry and wrong User/variant/parent/OLD+NEW scopes deny before effects",async()=>{
  const f=await runtimeFixture();
  try {
    await expect(f.a.query('UPDATE "Lot" SET quantity=3 WHERE id=$1',[f.ids.lot])).rejects.toMatchObject({code:"42501"});
    const args=["CompleteFixture.v1",f.ids.seller,f.session,f.ids.reservation,f.ids.seller,f.ids.buyer,f.ids.variant,"negative","d".repeat(64),randomUUID()];
    const sql='SELECT enter_complete_v1($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)';
    for(const [index,value] of [[1,randomUUID()],[2,f.buyerSession],[4,f.ids.buyer],[6,randomUUID()]] as const) {
      const bad=[...args]; bad[index]=value;
      await expect(f.a.query(sql,bad)).rejects.toMatchObject({code:"42501"});
    }
    await expect(f.a.query('SELECT enter_auth_v1($1,$2,$3,$2,$4,$5,$6,$7)',[args[0],f.ids.seller,f.session,f.ids.variant,"owner-escape",args[8],args[9]])).rejects.toMatchObject({code:"42501"});
    await f.a.query("BEGIN"); await f.a.query(sql,args); await f.a.query('SELECT prepare_write_v1()');
    for(const statement of [
      `UPDATE "Reservation" SET buyer_id='${f.ids.seller}' WHERE id='${f.ids.reservation}'`,
      `UPDATE "Reservation" SET listing_id='${randomUUID()}' WHERE id='${f.ids.reservation}'`,
      `UPDATE "Lot" SET user_id='${f.ids.buyer}',quantity=3,version=version+1 WHERE id='${f.ids.lot}'`,
      `UPDATE "Lot" SET quantity=1,version=version+1 WHERE id='${f.ids.lot}'`,
      `UPDATE "Lot" SET variant_id='${randomUUID()}',quantity=3,version=version+1 WHERE id='${f.ids.lot}'`,
    ]) {
      await f.a.query("SAVEPOINT negative");
      await expect(f.a.query(statement)).rejects.toMatchObject({code:"42501"});
      await f.a.query("ROLLBACK TO negative");
    }
    await f.a.query("ROLLBACK");
    expect((await f.db.c.query('SELECT quantity FROM "Lot"')).rows[0].quantity).toBe(5);
    expect((await f.db.c.query('SELECT count(*)::int n FROM "Transfer"')).rows[0].n).toBe(0);
  } finally {await f.a.query("ROLLBACK");await f.close();}
});

it("omitted COMPLETE finalizer rolls back absent buyer stock bootstrap and entry facts",async()=>{
  const f=await runtimeFixture({absentBuyerStock:true});
  try {
    await f.a.query("BEGIN");
    await f.a.query('SELECT enter_complete_v1($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',["CompleteFixture.v1",f.ids.seller,f.session,f.ids.reservation,f.ids.seller,f.ids.buyer,f.ids.variant,"unsealed","d".repeat(64),randomUUID()]);
    await f.a.query('SELECT prepare_write_v1()');
    expect((await f.a.query('SELECT version FROM "StockVersion" WHERE user_id=$1',[f.ids.buyer])).rows).toEqual([{version:0}]);
    await expect(f.a.query("COMMIT")).rejects.toMatchObject({code:"42501"});
    await f.a.query("ROLLBACK");
    expect((await f.db.c.query('SELECT count(*)::int n FROM "StockVersion" WHERE user_id=$1',[f.ids.buyer])).rows[0].n).toBe(0);
    expect((await f.db.c.query(`SELECT count(*)::int n FROM "${f.db.schema}_guard".context`)).rows[0].n).toBe(0);
  } finally {await f.a.query("ROLLBACK");await f.close();}
});
