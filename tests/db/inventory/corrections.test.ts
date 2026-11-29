import { afterEach, beforeEach, expect, test, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { inventoryFixture } from "./fixture";
import { handleInventoryRequest } from "../../../src/server/inventory/http";

beforeEach(() => vi.stubEnv("CARDALOG_TRUSTED_ORIGIN", "http://localhost"));
afterEach(() => vi.unstubAllEnvs());

test("AC-010 owned7 keep4 reserved2 plus active offer discloses FIFO; cancel writes nothing, confirm preserves floor and pins", async () => {
  const f = await inventoryFixture({ fresh: false, seed: async (c, ids) => {
    await c.query('UPDATE "Lot" SET quantity=7 WHERE id=$1', [ids.lot]);
    await c.query('UPDATE "Listing" SET quantity=1 WHERE id=$1', [ids.listing]);
  } });
  try {
    const before = await f.service.read(f.ids.variant);
    const pins = (await f.a.query('SELECT * FROM "ReservationAllocation" ORDER BY id')).rows;
    const listing = (await f.a.query('SELECT * FROM "Listing" ORDER BY id')).rows;
    const preview = await f.service.preview({ operation: "TRIM", variant_id: f.ids.variant, expected_stock_version: 0 });
    expect(preview).toMatchObject({ owned: 7, keep: 4, reserved: 2, offered: 1, removable: 3, retained: 4, stock_version: 0 });
    expect(preview.allocations).toEqual([{ lot_id: f.ids.lot, condition: "NM", quantity: 3, cost: { unit_cost: { amount_cents: "100", currency: "USD" }, cost_provenance: "RECORDED" }, expected_lot_version: 0, expected_cost_version: 0 }]);
    // Cancel is deliberately not a mutation endpoint: discard the token.
    expect(await f.service.read(f.ids.variant)).toEqual(before);
    expect((await f.a.query('SELECT count(*)::int n FROM "MutationReceipt" WHERE command LIKE \'Inventory%\'')).rows[0].n).toBe(0);
    for (const table of ["StockAdjustment", "StockAdjustmentAllocation", "Outbox"]) expect((await f.a.query(`SELECT count(*)::int n FROM "${table}"`)).rows[0].n).toBe(0);
    const confirmed = await f.service.preview({ operation: "TRIM", variant_id: f.ids.variant, expected_stock_version: 0 });
    await f.service.commit({ preview_token: confirmed.preview_token, idempotency_key: "confirm" });
    expect(await f.service.read(f.ids.variant)).toMatchObject({ owned: 4, keep: 4, reserved: 2, offered: 1, removable: 0, retained: 4, stock_version: 1 });
    expect((await f.a.query('SELECT * FROM "ReservationAllocation" ORDER BY id')).rows).toEqual(pins);
    expect((await f.a.query('SELECT * FROM "Listing" ORDER BY id')).rows).toEqual(listing);
    expect((await f.a.query('SELECT quantity FROM "StockAdjustmentAllocation"')).rows).toEqual([{ quantity: 3 }]);
    for (const table of ["LedgerEntry", "Transfer", "CostCorrection"]) expect((await f.a.query(`SELECT count(*)::int n FROM "${table}"`)).rows[0].n).toBe(0);
  } finally { await f.close(); }
});

test.each([null, "0", "100"])("same-cost %s correction is deterministic preview validation, no audit or receipt", async amount => {
  const f = await inventoryFixture();
  try {
    const cost = amount === null ? { unit_cost: null, cost_provenance: "UNKNOWN" as const } : { unit_cost: { amount_cents: amount, currency: "USD" as const }, cost_provenance: amount === "0" ? "RECORDED_ZERO" as const : "RECORDED" as const };
    await f.service.add({ variant_id: f.ids.variant, condition: "NM", quantity: 1, cost, expected_stock_version: 0, idempotency_key: "add" });
    const before = await f.service.read(f.ids.variant);
    const body = { lot_id: before.lots[0]!.id, expected_stock_version: 1, expected_lot_version: 0, expected_cost_version: 0, cost, reason: "Unchanged receipt" };
    const response = await handleInventoryRequest(new Request("http://localhost/api/collection/lots/cost-preview", { method: "POST", headers: { origin: "http://localhost", "content-type": "application/json" }, body: JSON.stringify(body) }), "COST_PREVIEW", { resolve: async () => f.service });
    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({ ok: false, error: { code: "VALIDATION" } });
    await expect(f.service.previewCost(body)).rejects.toThrow("VALIDATION");
    expect(await f.service.read(f.ids.variant)).toEqual(before);
    expect((await f.a.query('SELECT count(*)::int n FROM "CostCorrection"')).rows[0].n).toBe(0);
    expect((await f.a.query('SELECT command FROM "MutationReceipt" WHERE command LIKE \'Inventory%\'')).rows).toEqual([{ command: "InventoryAdd.v1" }]);
  } finally { await f.close(); }
});
