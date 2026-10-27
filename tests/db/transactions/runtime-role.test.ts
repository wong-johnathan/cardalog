import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));

import { executeGuarded } from "../../../src/server/transactions/kernel";
import { runtimeFixture } from "./runtime-fixture";

it("nonowner runtime executes legitimate concurrent guarded mutations but cannot DDL, disable constraints, assume owner or read retention ciphertext", async () => {
  const f = await runtimeFixture();
  try {
    const current = (await f.a.query("SELECT current_user AS name")).rows[0].name;
    expect(current).toBe(f.role); expect(current).not.toBe(f.owner);
    const result = await Promise.all([executeGuarded(f.runtime, f.definition, "runtime-one", { value: 0 }), executeGuarded(f.runtime, f.definition, "runtime-two", { value: 0 })]);
    expect(new Set(result.map((r) => r.receipt_id)).size).toBe(2);
    for (const sql of ['CREATE TABLE forbidden(id int)', 'ALTER TABLE "Lot" DISABLE TRIGGER ALL', "SET session_replication_role=replica", `SET ROLE "${f.owner}"`, 'TRUNCATE "Lot"', 'SELECT * FROM "RetainedEvidence"']) {
      await expect(f.a.query(sql)).rejects.toMatchObject({ code: "42501" });
    }
    expect((await f.db.c.query('SELECT count(*)::int n FROM "StockAdjustment"')).rows[0].n).toBe(2);
  } finally { await f.close(); }
});

it("restricted direct concurrent writers cannot bypass stock serialization and overcommit a seller", async () => {
  const f = await runtimeFixture();
  try {
    // Keep the actual two-session attack and final bound. Admission must reject
    // before either deferred validator can observe a private stale snapshot.
    for (const c of [f.a, f.b]) {
      await c.query("BEGIN");
      await c.query("SET LOCAL lock_timeout='2s'");
      await expect(c.query('INSERT INTO "Listing"(id,seller_id,variant_id,condition,quantity,unit_price_cents,status) VALUES ($1,$2,$3,\'NM\',2,150,\'ACTIVE\')', [randomUUID(), f.ids.seller, f.ids.variant])).rejects.toMatchObject({ code:"42501" });
    }
    const commits = await Promise.allSettled([f.a.query("COMMIT"), f.b.query("COMMIT")]);
    await f.a.query("ROLLBACK"); await f.b.query("ROLLBACK");
    const rows = (await f.db.c.query(`SELECT
      (SELECT sum(quantity)::int FROM "Lot") owned,
      (SELECT sum(quantity)::int FROM "Listing" WHERE status='ACTIVE') offered,
      (SELECT sum(quantity)::int FROM "Reservation" WHERE status='PENDING') pinned`)).rows[0];
    const committed = commits.filter((r) => r.status === "fulfilled" && r.value.command === "COMMIT").length;
    expect(committed).toBe(0); // COMMIT in an aborted transaction returns ROLLBACK.
    console.log("Restricted direct-writer acceptance:", { committed, ...rows });
    // A green DDL-denial test is not the required guarded-write boundary.
    expect(rows.offered + rows.pinned, "runtime admission must prevent stock overcommit").toBeLessThanOrEqual(rows.owned);
  } finally { await f.close(); }
});
