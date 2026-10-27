import { expect, test, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { InventoryService } from "../../../src/server/inventory/service";
import type { AddLotRequest, PrivateLot } from "../../../src/contracts/inventory";
import { runtimeFixture } from "../transactions/runtime-fixture";

async function fixture(fresh = true) {
  const f = await runtimeFixture({ freshOwner: fresh });
  await f.db.c.query(`INSERT INTO "${f.db.schema}_guard".command SELECT $1,cmd,'INVENTORY',1 FROM unnest(ARRAY['InventoryAdd.v1','InventoryKeep.v1','InventoryCommit.v1','InventoryCost.v1']) cmd`, [f.role]);
  await f.db.c.query(`GRANT SELECT ON "Variant","Printing","Card","VariantPolicy","KeepOverride","CostCorrection","StockAdjustmentAllocation" TO "${f.role}"`);
  await f.db.c.query(`GRANT INSERT ON "KeepOverride","CostCorrection","StockAdjustmentAllocation" TO "${f.role}"`);
  await f.db.c.query(`GRANT UPDATE ON "KeepOverride" TO "${f.role}"`);
  const service = new InventoryService(f.runtime, { user_id: f.ids.seller, session_id: f.session }, Buffer.alloc(32, 7));
  return { ...f, service };
}
const cost = (cents: string | null): PrivateLot["cost"] => cents === null ? { unit_cost: null, cost_provenance: "UNKNOWN" } : { unit_cost: { amount_cents: cents, currency: "USD" }, cost_provenance: cents === "0" ? "RECORDED_ZERO" : "RECORDED" };

test("E1 persists separate optional acquisition batches, zero distinct, no P/L; scoped receipt retry before stale CAS", async () => {
  const f = await fixture();
  try {
    let version = 0;
    for (const [quantity, cents] of [[2,"1000"],[3,"2000"],[1,null],[1,"0"]] as const) {
      const request: AddLotRequest = { variant_id: f.ids.variant, condition: "NM", quantity, expected_stock_version: version, ...(cents === null ? {} : { cost: cost(cents) }), idempotency_key: `batch-${version}` };
      const first = await f.service.add(request);
      expect((await f.service.add(request)).receipt_id).toBe(first.receipt_id);
      version++;
    }
    const state = await f.service.read(f.ids.variant);
    expect(state.lots.map(l => [l.quantity,l.cost.unit_cost?.amount_cents ?? null,l.cost.cost_provenance])).toEqual([[2,"1000","RECORDED"],[3,"2000","RECORDED"],[1,null,"UNKNOWN"],[1,"0","RECORDED_ZERO"]]);
    expect(state.stock_version).toBe(4);
    expect((await f.a.query('SELECT count(*)::int n FROM "LedgerEntry"')).rows[0].n).toBe(0);
    const preview = await f.service.preview({ operation: "TRIM", variant_id: f.ids.variant, expected_stock_version: 4 });
    expect(preview).toMatchObject({ owned: 7, keep: 4, retained: 4, removable: 3 });
    expect((await f.service.read(f.ids.variant)).stock_version).toBe(4); // cancel/no confirm
    const input = { preview_token: preview.preview_token, idempotency_key: "trim" };
    const first = await f.service.commit(input);
    expect((await f.service.commit(input)).receipt_id).toBe(first.receipt_id);
    expect((await f.service.read(f.ids.variant)).lots.map(l => l.quantity)).toEqual([0,2,1,1]);
    expect((await f.a.query('SELECT count(*)::int n FROM "LedgerEntry"')).rows[0].n).toBe(0);
  } finally { await f.close(); }
});

test("concurrent owner adds CAS: exactly one persists; changed scoped payload conflicts", async () => {
  const f = await fixture();
  try {
    const input: AddLotRequest = { variant_id: f.ids.variant, condition: "NM", quantity: 7, expected_stock_version: 0, idempotency_key: "first" };
    const results = await Promise.allSettled([f.service.add(input), f.service.add({ ...input, idempotency_key: "second" })]);
    expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter(r => r.status === "rejected")).toHaveLength(1);
    expect((await f.service.read(f.ids.variant)).lots).toHaveLength(1);
    const key = results[0].status === "fulfilled" ? "first" : "second";
    await expect(f.service.add({ ...input, quantity: 8, idempotency_key: key })).rejects.toThrow("IDEMPOTENCY_CONFLICT");
  } finally { await f.close(); }
});

test("keep override 2/null/zero, stale keep/trim race, and condition split preserve FIFO/cost", async () => {
  const f = await fixture();
  try {
    await f.service.add({ variant_id: f.ids.variant, condition: "NM", quantity: 7, expected_stock_version: 0, cost: cost("0"), idempotency_key: "add" });
    const old = await f.service.preview({ operation: "TRIM", variant_id: f.ids.variant, expected_stock_version: 1 });
    await f.service.keep({ variant_id: f.ids.variant, keep: 2, expected_stock_version: 1, idempotency_key: "keep2" });
    expect((await f.service.preview({ operation: "TRIM", variant_id: f.ids.variant, expected_stock_version: 2 })).removable).toBe(5);
    await expect(f.service.commit({ preview_token: old.preview_token, idempotency_key: "stale" })).rejects.toThrow(/STALE/);
    await f.service.keep({ variant_id: f.ids.variant, keep: null, expected_stock_version: 2, idempotency_key: "inherit" });
    expect((await f.service.read(f.ids.variant)).keep).toBe(4);
    const before = (await f.service.read(f.ids.variant)).lots[0]!;
    const p = await f.service.preview({ operation: "RECLASSIFY", variant_id: f.ids.variant, expected_stock_version: 3, condition: "NM", to_condition: "LP", quantity: 2 });
    await f.service.commit({ preview_token: p.preview_token, idempotency_key: "split" });
    const lots = (await f.service.read(f.ids.variant)).lots;
    expect(lots.map(l => l.quantity).sort()).toEqual([2,5]);
    expect(lots.every(l => l.acquired_at === before.acquired_at && l.fifo_tie_id === before.fifo_tie_id && l.cost.unit_cost?.amount_cents === "0")).toBe(true);
    await f.service.keep({ variant_id: f.ids.variant, keep: 0, expected_stock_version: 4, idempotency_key: "keep0" });
    expect((await f.service.preview({ operation: "TRIM", variant_id: f.ids.variant, expected_stock_version: 5 })).removable).toBe(7);
  } finally { await f.close(); }
});

test("ordinary cost correction audits unknown->zero and rejects active pending pins", async () => {
  const f = await fixture();
  try {
    await f.service.add({ variant_id: f.ids.variant, condition: "LP", quantity: 1, expected_stock_version: 0, idempotency_key: "add" });
    const lot = (await f.service.read(f.ids.variant)).lots[0]!;
    const body = { lot_id: lot.id, expected_stock_version: 1, expected_lot_version: 0, expected_cost_version: 0, cost: cost("0"), reason: "Recorded receipt" };
    const preview = await f.service.previewCost(body);
    await f.service.correct({ ...body, preview_token: preview.preview_token, idempotency_key: "correct" });
    expect((await f.service.read(f.ids.variant)).lots[0]).toMatchObject({ cost: cost("0"), cost_version: 1, version: 0 });
    expect((await f.a.query('SELECT before_cents,after_cents::text amount,reason FROM "CostCorrection"')).rows).toEqual([{ before_cents: null, amount: "0", reason: "Recorded receipt" }]);
  } finally { await f.close(); }
  const p = await fixture(false);
  try {
    await expect(p.service.previewCost({ lot_id: p.ids.lot, expected_stock_version: 0, expected_lot_version: 0, expected_cost_version: 0, cost: cost("0"), reason: "No silent pin rewrite" })).rejects.toThrow("RESERVED_COST_REVIEW_REQUIRED");
  } finally { await p.close(); }
});

test("real pending per-lot pins survive FIFO removal/trim, direct DML and foreign owner fail closed", async () => {
  const f = await fixture(false);
  try {
    await f.service.keep({ variant_id: f.ids.variant, keep: 0, expected_stock_version: 0, idempotency_key: "keep" });
    const preview = await f.service.preview({ operation: "TRIM", variant_id: f.ids.variant, expected_stock_version: 1 });
    expect(preview).toMatchObject({ owned: 5, reserved: 2, removable: 3, retained: 2 });
    await f.service.commit({ preview_token: preview.preview_token, idempotency_key: "trim" });
    expect((await f.service.read(f.ids.variant)).lots[0]!.quantity).toBe(2);
    await expect(f.a.query('UPDATE "Lot" SET quantity=0 WHERE id=$1', [f.ids.lot])).rejects.toMatchObject({ code: "42501" });
    const foreign = new InventoryService(f.runtime, { user_id: f.ids.buyer, session_id: f.buyerSession }, Buffer.alloc(32, 7));
    await expect(foreign.previewCost({ lot_id: f.ids.lot, expected_stock_version: 2, expected_lot_version: 1, expected_cost_version: 0, cost: cost("0"), reason: "foreign" })).rejects.toThrow("NOT_FOUND");
    await expect(foreign.commit({ preview_token: preview.preview_token, idempotency_key: "stolen" })).rejects.toThrow("FORBIDDEN");
  } finally { await f.close(); }
});
