import { expect, test } from "vitest";
import { planInventory } from "../../../src/server/inventory/planner";

const lot = (id: string, quantity: number, condition: "NM" | "LP" = "NM", pinned = 0) => ({
  id, quantity, condition, pinned, acquired_at: "2026-01-01T00:00:00.000Z", fifo_tie_id: id,
  version: 0, cost_version: 0, unit_cost_cents: null as string | null, cost_provenance: "UNKNOWN" as const,
});
const state = { stock_version: 0, keep: 4, lots: [lot("a", 2), lot("b", 3), lot("c", 1), lot("d", 1)], offered: {} };
test("E1 trim removes stable FIFO uncommitted quantities, not a sale", () => {
  expect(planInventory(state, { operation: "TRIM" })).toMatchObject({ owned: 7, retained: 4, removable: 3, allocations: [{ lot_id: "a", quantity: 2 }, { lot_id: "b", quantity: 1 }] });
});
test("keep null is resolved before planning; zero and keep above owned are distinct", () => {
  expect(planInventory({ ...state, keep: 0 }, { operation: "TRIM" }).removable).toBe(7);
  expect(planInventory({ ...state, keep: 20 }, { operation: "TRIM" }).removable).toBe(0);
});
test("condition filtering precedes FIFO and pinned middle lots/offers stay protected", () => {
  const s = { ...state, keep: 0, lots: [lot("a", 2, "LP"), lot("b", 3, "NM", 2), lot("c", 2)], offered: { NM: 1 } };
  expect(planInventory(s, { operation: "REMOVE", condition: "NM", quantity: 2 }).allocations).toEqual([{ lot_id: "b", quantity: 1 }, { lot_id: "c", quantity: 1 }]);
  expect(() => planInventory(s, { operation: "REMOVE", condition: "NM", quantity: 3 })).toThrow("STOCK_PROTECTED");
});
test("reclassification preserves owned total, respects pins and does not apply a removal keep floor", () => {
  expect(planInventory(state, { operation: "RECLASSIFY", condition: "NM", to_condition: "LP", quantity: 6 })).toMatchObject({ owned: 7, retained: 7, removable: 6 });
});
test("equal acquisition timestamps sort tie ID then lot ID without mutating read state", () => {
  const lots = [lot("z", 1), { ...lot("b", 2), fifo_tie_id: "a" }, { ...lot("a", 1), fifo_tie_id: "a" }];
  expect(planInventory({ ...state, lots, keep: 0 }, { operation: "TRIM" }).allocations.map(a => a.lot_id)).toEqual(["a", "b", "z"]);
  expect(lots.map(l => l.id)).toEqual(["z", "b", "a"]);
});
test("invalid/corrupt persisted quantities fail closed rather than hiding overcommit", () => {
  expect(() => planInventory({ ...state, lots: [lot("a", 1, "NM", 2)] }, { operation: "TRIM" })).toThrow("INVENTORY_INVARIANT");
});
