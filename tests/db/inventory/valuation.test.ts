import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { inventoryFixture } from "./fixture";
import { calculateInventoryValuation } from "../../../finance/valuation";
import type { ValuationPosition } from "../../../src/contracts/inventory";

// Persisted stock/calculator integration only; this does not establish source
// eligibility or a PricePoint adapter. Quotes below are explicitly synthetic.
it("persisted separate cost batches plus listed/reserved copies reconcile once", async () => {
  const f = await inventoryFixture({ fresh: false, seed: async (c, ids) => {
    // Existing five-copy lot has two pending pins; retain that valid history.
    // Add separate unknown/zero batches and a one-copy open offer.
    for (const [cents, provenance] of [[null, "UNKNOWN"], [0, "RECORDED_ZERO"]] as const) {
      await c.query('INSERT INTO "Lot"(id,user_id,variant_id,condition,quantity,unit_cost_cents,cost_provenance,acquired_at,fifo_tie_id) VALUES ($1,$2,$3,\'LP\',1,$4,$5,now(),$1)', [randomUUID(), ids.seller, ids.variant, cents, provenance]);
    }
    await c.query('INSERT INTO "Listing"(id,seller_id,variant_id,condition,quantity,unit_price_cents,status) VALUES ($1,$2,$3,\'LP\',1,2500,\'ACTIVE\')', [randomUUID(), ids.seller, ids.variant]);
  } });
  try {
    const state = await f.service.read(f.ids.variant);
    expect(state).toMatchObject({ owned: 7, offered: 1, reserved: 2 });
    expect(state.lots.map(l => l.cost.cost_provenance).sort()).toEqual(["RECORDED", "RECORDED_ZERO", "UNKNOWN"]);
    const reference: NonNullable<ValuationPosition["reference"]> = { value_cents: "1500", currency: "USD", source: "synthetic", quote_type: "reference", source_scope: "finish-only", as_of: "2026-10-27T00:00:00.000Z", freshness: "CURRENT", mapping: "EXACT" };
    const position = { variant_id: f.ids.variant, quantity: state.lots.reduce((n, l) => n + l.quantity, 0), reference };
    const before = state.lots.map(l => l.cost);
    expect(calculateInventoryValuation([position])).toMatchObject({ total_quantity: 7, priced_quantity: 7, current_value: { amount_cents: "10500", currency: "USD" } });
    expect(calculateInventoryValuation([{ ...position, reference: { ...reference, value_cents: "1800" } }]).current_value).toEqual({ amount_cents: "12600", currency: "USD" });
    expect(calculateInventoryValuation([{ ...position, reference: null }])).toMatchObject({ status: "UNAVAILABLE", current_value: null, unvalued_quantity: 7 });
    expect((await f.service.read(f.ids.variant)).lots.map(l => l.cost)).toEqual(before);
    expect((await f.a.query('SELECT count(*)::int n FROM "Transfer"')).rows[0].n).toBe(0);
    expect((await f.a.query('SELECT count(*)::int n FROM "LedgerEntry"')).rows[0].n).toBe(0);
  } finally { await f.close(); }
});
