
import pg from "pg";
import { expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { lockScopes, lockUsers, lockStockAndRows, type LockPlan, type Tx } from "../../../src/server/transactions/locks";
import { executeGuarded } from "../../../src/server/transactions/kernel";
import { kernelFixture } from "./kernel-fixture";
import { runtimeFixture } from "./runtime-fixture";
import { completionFixture, type SeedIds } from "../schema/completion-fixture";

it.each(["OWNER","DEAL","COMPLETE","COST_RECONCILE","DISABLE_CLEANUP"] as const)("real held lock scope for %s has no counterpart late locks", async (kind) => {
  const f = await kernelFixture();
  const other = new pg.Client({connectionString:process.env.TEST_DATABASE_URL}); await other.connect();
  try {
    const rows = {listing_ids:[f.ids.listing],reservation_ids:[f.ids.reservation],lot_ids:[f.ids.lot]};
    const parties = {seller:f.ids.seller,buyer:f.ids.buyer,variant:f.ids.variant};
    const plan: LockPlan = kind === "OWNER" ? {...rows,kind,owner:f.ids.seller,variant:f.ids.variant} :
      kind === "COST_RECONCILE" ? {...rows,kind,seller:f.ids.seller,variant:f.ids.variant} :
      kind === "DISABLE_CLEANUP" ? {...rows,...parties,kind,disabled:f.ids.buyer} : {...rows,...parties,kind};
    if (kind === "DISABLE_CLEANUP") await f.db.c.query('UPDATE "User" SET disabled_at=now() WHERE id=$1',[f.ids.buyer]);
    await other.query(`SET search_path TO "${f.db.schema}"`);
    await f.client.$transaction(async (tx) => {
      await lockUsers(tx,plan); await lockStockAndRows(tx,plan);
      const scopes = lockScopes(plan);
      for (const user of [f.ids.seller,f.ids.buyer]) {
        await other.query("BEGIN");
        const query = other.query('SELECT id FROM "User" WHERE id=$1 FOR UPDATE NOWAIT',[user]);
        if (scopes.users.includes(user)) await expect(query).rejects.toMatchObject({code:"55P03"});
        else await expect(query).resolves.toBeDefined();
        await other.query("ROLLBACK");
      }
      for (const owner of [f.ids.seller,f.ids.buyer]) {
        await other.query("BEGIN");
        const query = other.query('SELECT version FROM "StockVersion" WHERE user_id=$1 AND variant_id=$2 FOR UPDATE NOWAIT',[owner,f.ids.variant]);
        if (scopes.stocks.some((stock) => stock.owner===owner)) await expect(query).rejects.toMatchObject({code:"55P03"});
        else await expect(query).resolves.toBeDefined();
        await other.query("ROLLBACK");
      }
      for (const table of ["Listing","Reservation","Lot"]) {
        await other.query("BEGIN");
        await expect(other.query(`SELECT id FROM "${table}" FOR UPDATE NOWAIT`)).rejects.toMatchObject({code:"55P03"});
        await other.query("ROLLBACK");
      }
    });
  } finally {await other.end(); await f.close();}
});
it("reverse-role completion lock sets serialize both stock owners without deadlock", async () => {
  const f = await runtimeFixture({reverseDeal:true});
  try {
    const make=(ids:SeedIds,session:string)=>({...f.definition,command:"CompleteFixture.v1",identity:{kind:"USER" as const,user_id:ids.seller,session_id:session},
      discover:async()=>({kind:"COMPLETE" as const,seller:ids.seller,buyer:ids.buyer,variant:ids.variant,listing_ids:[ids.listing],reservation_ids:[ids.reservation],lot_ids:[ids.lot]}),
      mutate:async(tx:Tx,id:string)=>{
        await completionFixture({query:(sql,params)=>tx.$executeRawUnsafe(sql,...params)},ids,undefined,id);
        await tx.$executeRawUnsafe('UPDATE "StockVersion" SET version=version+1 WHERE variant_id=$1::uuid',ids.variant);
        await tx.$executeRawUnsafe('INSERT INTO "Outbox" VALUES ($1::uuid,\'Completed\',\'{}\',\'Reservation\',$2::uuid,0,\'PENDING\',0)',id,ids.reservation);
        return {resource_kind:"Reservation",resource_id:ids.reservation,result_version:1,outcome:"COMPLETED"};
      },project:async()=>({exists:true})});
    const result = await Promise.all([executeGuarded(f.runtime,make(f.ids,f.session),"forward",{value:0}),executeGuarded(f.runtime,make(f.reverseIds!,f.buyerSession),"reverse",{value:0})]);
    expect(new Set(result.map((r) => r.receipt_id)).size).toBe(2);
    // The former synthetic adjustments are now two actual opposite terminal
    // bundles: stronger evidence than only helper lock simulation.
    for(const table of ["Transfer","SaleAllocation","LedgerEntry","Outbox"]) expect((await f.db.c.query(`SELECT count(*)::int n FROM "${table}"`)).rows[0].n).toBe(2);
    expect((await f.db.c.query('SELECT quantity FROM "Lot" WHERE source_tx_id IS NULL')).rows).toEqual([{quantity:3},{quantity:3}]);
    expect((await f.db.c.query('SELECT version FROM "StockVersion"')).rows).toEqual([{version:2},{version:2}]);
  } finally {await f.close();}
});
it("rejects discovery drift before any mutation instead of acquiring new late identities", async () => {
  const f = await runtimeFixture();
  try {
    let calls = 0;
    const definition = {...f.definition,discover:async () => ({...await f.definition.discover(),lot_ids:++calls===1?[f.ids.lot]:[]})};
    await expect(executeGuarded(f.runtime,definition,"drift",{value:0})).rejects.toThrow("LOCK_PLAN_CHANGED");
    expect((await f.db.c.query('SELECT count(*)::int n FROM "StockAdjustment"')).rows[0].n).toBe(0);
  } finally {await f.close();}
});
