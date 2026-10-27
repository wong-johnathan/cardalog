import { randomUUID } from "node:crypto";
import { expect, test, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { inventoryFixture } from "./fixture";

test("inventory planned body is single-use and a fully sealed write cannot mutate again in its transaction", async () => {
  const f = await inventoryFixture();
  try {
    for (const phase of ["planned", "sealed"] as const) {
      await f.a.query("BEGIN");
      try {
        const id = randomUUID(), hash = "a".repeat(64);
        const principal = (await f.a.query('SELECT enter_inventory_v1($1,$2,$3,$2,$4,$5,$6,$7) p', ["InventoryKeep.v1", f.ids.seller, f.session, f.ids.variant, phase, hash, id])).rows[0].p;
        await f.a.query('SELECT prepare_write_v1()');
        const plan = (await f.a.query('SELECT plan_inventory_v1($1) p', [{ operation: "KEEP", stock_version: 0, keep: 0 }])).rows[0].p;
        if (phase === "planned") {
          await expect(f.a.query('SELECT plan_inventory_v1($1)', [{ operation: "KEEP", stock_version: 0, keep: 1 }])).rejects.toMatchObject({ code: "42501" });
          continue;
        }
        await f.a.query('INSERT INTO "KeepOverride" SELECT * FROM jsonb_populate_record(NULL::"KeepOverride",$1)', [plan.keep]);
        await f.a.query('UPDATE "StockVersion" SET version=1 WHERE user_id=$1 AND variant_id=$2', [f.ids.seller, f.ids.variant]);
        await f.a.query('INSERT INTO "Outbox"(id,event_type,payload,effect_type,effect_id,event_ordinal,status,attempts) VALUES ($1,\'InventoryChanged\',\'{}\',\'Inventory\',$1,0,\'PENDING\',0)', [id]);
        await f.a.query('INSERT INTO "MutationReceipt"(id,principal_id,command,client_key,payload_hash,resource_kind,resource_id,result_version,outcome) VALUES ($1,$2,\'InventoryKeep.v1\',$3,$4,\'Inventory\',$1,1,\'ACCEPTED\')', [id, principal, phase, hash]);
        await f.a.query('SELECT seal_write_v1($1)', [id]);
        await expect(f.a.query('UPDATE "KeepOverride" SET keep=1 WHERE user_id=$1 AND variant_id=$2', [f.ids.seller, f.ids.variant])).rejects.toMatchObject({ code: "42501" });
      } finally { await f.a.query("ROLLBACK"); }
    }
    expect((await f.service.read(f.ids.variant)).stock_version).toBe(0);
    // Guarded positive after rolled-back denial proves no lingering admission or
    // owner escape is being used to manufacture success.
    await f.service.keep({ variant_id: f.ids.variant, keep: 0, expected_stock_version: 0, idempotency_key: "positive" });
    expect((await f.service.read(f.ids.variant)).stock_version).toBe(1);
  } finally { await f.close(); }
});
