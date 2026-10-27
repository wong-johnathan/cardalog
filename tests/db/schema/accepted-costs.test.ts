import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { database, seed } from "./fixtures";
import { completionFixture } from "./completion-fixture";
import { acceptedCostFixture, anotherDealFixture } from "./cost-fixture";
import type pg from "pg";
import type { SeedIds } from "./completion-fixture";

async function complete(c: pg.Client, ids: SeedIds) {
  const effect = randomUUID();
  const bundle = await completionFixture(c, ids, undefined, effect);
  await c.query('INSERT INTO "MutationReceipt"(id,principal_id,command,client_key,payload_hash,resource_kind,resource_id,result_version,outcome) VALUES ($1::uuid,$2,\'CompleteAccepted.v1\',$1::uuid::text,$3,\'Reservation\',$4,1,\'COMPLETED\')', [effect, ids.principal, "f".repeat(64), ids.reservation]);
  return bundle;
}

it.each([false, true])("all-affected cost acceptance spans two buyers atomically (omit second acceptance=%s)", async (omitSecond) => {
  const f = await database();
  try {
    const first = await seed(f.c); const buyer = randomUUID();
    await f.c.query('INSERT INTO "User"(id) VALUES ($1)', [buyer]);
    await f.c.query("BEGIN");
    const second = await anotherDealFixture(f.c, first, first.seller, buyer, first.lot);
    await f.c.query("COMMIT");
    const clocks = (await f.c.query('SELECT id,sold_at,due_at,original_revision_id FROM "Reservation" ORDER BY id')).rows;
    await f.c.query("BEGIN");
    const revised = await acceptedCostFixture(f.c, omitSecond ? [first] : [first, second], 200);
    if (omitSecond) {
      await expect(f.c.query("COMMIT")).rejects.toMatchObject({ code: "23514" });
      await f.c.query("ROLLBACK");
      expect((await f.c.query('SELECT unit_cost_cents::text,cost_version FROM "Lot"')).rows).toEqual([{ unit_cost_cents: "100", cost_version: 0 }]);
      expect((await f.c.query('SELECT count(*)::int n FROM "ReservationRevision"')).rows[0].n).toBe(2);
      expect((await f.c.query('SELECT count(*)::int n FROM "CostCorrection"')).rows[0].n).toBe(0);
    } else {
      await f.c.query("COMMIT");
      expect((await f.c.query('SELECT revision_no,effective_cost_total_cents::text FROM "ReservationRevision" ORDER BY revision_no')).rows).toEqual([
        { revision_no: 1, effective_cost_total_cents: "200" }, { revision_no: 1, effective_cost_total_cents: "200" },
        { revision_no: 2, effective_cost_total_cents: "400" }, { revision_no: 2, effective_cost_total_cents: "400" },
      ]);
      // First completion changes shared Lot.version, but the other accepted pin is still valid.
      for (const ids of revised) { await f.c.query("BEGIN"); await complete(f.c, ids); await f.c.query("COMMIT"); }
      expect((await f.c.query('SELECT quantity FROM "Lot" WHERE id=$1', [first.lot])).rows[0].quantity).toBe(1);
      expect((await f.c.query('SELECT cost_cents::text,gross_cents::text FROM "LedgerEntry"')).rows).toEqual([{ cost_cents: "400", gross_cents: "-100" }, { cost_cents: "400", gross_cents: "-100" }]);
    }
    expect((await f.c.query('SELECT id,sold_at,due_at,original_revision_id FROM "Reservation" ORDER BY id')).rows).toEqual(clocks);
  } finally { await f.close(); }
});

it("buyer resale consumes its own agreed-price basis without invalidating either immutable original transfer", async () => {
  const f = await database();
  try {
    const first = await seed(f.c);
    await f.c.query("BEGIN"); const original = await completionFixture(f.c, first); await f.c.query("COMMIT");
    const third = randomUUID(); await f.c.query('INSERT INTO "User"(id) VALUES ($1)', [third]);
    await f.c.query("BEGIN");
    const resale = await anotherDealFixture(f.c, first, first.buyer, third, original.buyerLot, 100, 150);
    await f.c.query("COMMIT");
    await f.c.query("BEGIN"); await complete(f.c, resale); await f.c.query("COMMIT");
    expect((await f.c.query('SELECT quantity FROM "Lot" WHERE id=$1', [original.buyerLot])).rows[0].quantity).toBe(0);
    expect((await f.c.query('SELECT cost_cents::text,gross_cents::text FROM "LedgerEntry" ORDER BY proceeds_cents DESC')).rows).toEqual([{ cost_cents: "200", gross_cents: "100" }, { cost_cents: "300", gross_cents: "-100" }]);
    expect((await f.c.query('SELECT count(*)::int n FROM "Transfer"')).rows[0].n).toBe(2);
  } finally { await f.close(); }
});
