import { randomUUID } from "node:crypto";
import { PrismaPg } from "@prisma/adapter-pg";
import pg from "pg";
import { expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { PrismaClient } from "../../../src/server/generated/prisma/client";
import { lockScopes, lockUsers, lockStockAndRows, type LockPlan } from "../../../src/server/transactions/locks";
import { executeGuarded } from "../../../src/server/transactions/kernel";
import { kernelFixture } from "./kernel-fixture";
import { runtimeFixture } from "./runtime-fixture";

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
  const f = await kernelFixture();
  const second = new PrismaClient({adapter:new PrismaPg({connectionString:process.env.TEST_DATABASE_URL,options:`-c search_path=${f.db.schema}`},{schema:f.db.schema})});
  try {
    const session = randomUUID();
    await f.db.c.query('INSERT INTO "Session" VALUES ($1,$2,\'reverse\',now()+interval \'1 hour\',NULL)',[session,f.ids.buyer]);
    const forward = {...f.definition,discover:async () => ({kind:"COMPLETE" as const,seller:f.ids.seller,buyer:f.ids.buyer,variant:f.ids.variant,listing_ids:[],reservation_ids:[],lot_ids:[]})};
    const reverse = {...forward,identity:{kind:"USER" as const,user_id:f.ids.buyer,session_id:session},
      discover:async () => ({kind:"COMPLETE" as const,seller:f.ids.buyer,buyer:f.ids.seller,variant:f.ids.variant,listing_ids:[],reservation_ids:[],lot_ids:[]})};
    const result = await Promise.all([executeGuarded(f.client,forward,"forward",{value:0}),executeGuarded(second,reverse,"reverse",{value:0})]);
    expect(new Set(result.map((r) => r.receipt_id)).size).toBe(2);
    expect((await f.db.c.query('SELECT count(*)::int n FROM "StockAdjustment"')).rows[0].n).toBe(2);
  } finally {await second.$disconnect();await f.close();}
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
