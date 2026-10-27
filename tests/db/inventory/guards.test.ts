import { randomUUID } from "node:crypto";
import { expect, test, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { executeGuarded } from "../../../src/server/transactions/kernel";
import { AddLotRequestSchema } from "../../../src/contracts/inventory";
import { inventoryFixture } from "./fixture";
import type pg from "pg";

async function entered(f: Awaited<ReturnType<typeof inventoryFixture>>, c: pg.Client, command = "InventoryAdd.v1", owner = f.ids.seller) {
  await c.query('SELECT enter_inventory_v1($1,$2,$3,$4,$5,$6,$7,$8)', [command, f.ids.seller, f.session, owner, f.ids.variant, randomUUID(), "a".repeat(64), randomUUID()]);
}
test("restricted inventory login cannot bypass admission, assume guard/owner, change ingress or invoke private seal", async () => {
  const f = await inventoryFixture();
  try {
    await f.service.add({ variant_id: f.ids.variant, condition: "NM", quantity: 2, expected_stock_version: 0, idempotency_key: "positive" });
    const lot = (await f.service.read(f.ids.variant)).lots[0]!;
    const migrator = (await f.db.c.query('SELECT current_user name')).rows[0].name;
    for (const sql of [
      `UPDATE "Lot" SET quantity=0 WHERE id='${lot.id}'`,
      `SET ROLE "${f.guard}"`, `SET ROLE "${f.job}"`, `SET ROLE "${migrator}"`,
      'ALTER TABLE "Lot" DISABLE TRIGGER guard_admit',
      `SELECT seal_inventory_v1('${randomUUID()}')`,
      `SELECT * FROM "${f.db.schema}_guard".inventory_lot`,
    ]) await expect(f.a.query(sql)).rejects.toMatchObject({ code: "42501" });
    expect((await f.service.read(f.ids.variant)).lots[0]!.quantity).toBe(2);
    const acl = (await f.db.c.query(`SELECT p.proname,r.rolname owner,
      EXISTS(SELECT 1 FROM aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) x WHERE x.grantee=0 AND x.privilege_type='EXECUTE') public_execute,
      has_function_privilege($2,p.oid,'EXECUTE') runtime_execute
      FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace JOIN pg_roles r ON r.oid=p.proowner
      WHERE n.nspname=$1 AND p.proname IN ('enter_inventory_v1','plan_inventory_v1','seal_inventory_v1') ORDER BY p.proname`, [f.db.schema, f.role])).rows;
    expect(acl).toEqual([
      { proname: "enter_inventory_v1", owner: f.guard, public_execute: false, runtime_execute: true },
      { proname: "plan_inventory_v1", owner: f.guard, public_execute: false, runtime_execute: true },
      { proname: "seal_inventory_v1", owner: f.guard, public_execute: false, runtime_execute: false },
    ]);
  } finally { await f.close(); }
});

test("inventory phase, exact planned rows, extra scope arrays and foreign owner all fail closed with no durable effects", async () => {
  const f = await inventoryFixture();
  try {
    const body = { operation: "ADD", stock_version: 0, quantity: 1, condition: "NM", cost_cents: null, provenance: "UNKNOWN" };
    await expect(f.a.query('SELECT plan_inventory_v1($1)', [body])).rejects.toMatchObject({ code: "42501" });
    for (const attempt of ["foreign", "before-prepare", "scope-array", "wrong-row"] as const) {
      await f.a.query("BEGIN");
      try {
        if (attempt === "foreign") {
          await expect(entered(f, f.a, "InventoryAdd.v1", f.ids.buyer)).rejects.toMatchObject({ code: "42501" });
          continue;
        }
        await entered(f, f.a);
        if (attempt === "before-prepare") {
          await expect(f.a.query('SELECT plan_inventory_v1($1)', [body])).rejects.toMatchObject({ code: "42501" });
          continue;
        }
        await f.a.query("SELECT prepare_write_v1()");
        if (attempt === "scope-array") await expect(f.a.query('SELECT plan_inventory_v1($1)', [{ ...body, lot_ids: [f.ids.lot] }])).rejects.toMatchObject({ code: "22023" });
        else {
          const plan = (await f.a.query('SELECT plan_inventory_v1($1) p', [body])).rows[0].p;
          await expect(f.a.query('INSERT INTO "Lot" SELECT * FROM jsonb_populate_record(NULL::"Lot",$1)', [{ ...plan.lots[0].after, quantity: 2 }])).rejects.toMatchObject({ code: "42501" });
        }
      } finally { await f.a.query("ROLLBACK"); }
    }
    // Kernel rejects supplied member arrays before DB entry; the DB has no array
    // overload and rejects arrays in the typed plan as exercised above.
    const input = { variant_id: f.ids.variant, condition: "NM" as const, quantity: 1, expected_stock_version: 0, idempotency_key: "arrays" };
    await expect(executeGuarded(f.runtime, {
      command: "InventoryAdd.v1", schema: AddLotRequestSchema, identity: { kind: "USER", user_id: f.ids.seller, session_id: f.session },
      discover: async () => ({ kind: "INVENTORY", owner: f.ids.seller, variant: f.ids.variant, lot_ids: [f.ids.lot], listing_ids: [], reservation_ids: [] }),
      authorize: async () => {}, validateNew: async () => {}, mutate: async () => { throw new Error("MUST_NOT_REACH"); }, project: async () => null,
    }, input.idempotency_key, input)).rejects.toThrow("FORBIDDEN");
    expect((await f.service.read(f.ids.variant)).owned).toBe(0);
    expect((await f.a.query('SELECT count(*)::int n FROM "MutationReceipt" WHERE command LIKE \'Inventory%\'')).rows[0].n).toBe(0);
  } finally { await f.close(); }
});
