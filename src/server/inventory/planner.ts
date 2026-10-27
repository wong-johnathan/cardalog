import type { z } from "zod";
import type { ConditionSchema } from "../../contracts/common";

type Condition = z.infer<typeof ConditionSchema>;
export type LotState = Readonly<{
  id: string; quantity: number; condition: Condition; pinned: number;
  acquired_at: string; fifo_tie_id: string; version: number; cost_version: number;
  unit_cost_cents: string | null; cost_provenance: "UNKNOWN" | "RECORDED_ZERO" | "RECORDED";
}>;
export type InventoryState = Readonly<{
  stock_version: number; keep: number; lots: readonly LotState[];
  offered: Readonly<Partial<Record<Condition, number>>>;
}>;
export type Operation = { operation: "TRIM" } | { operation: "REMOVE"; condition: Condition; quantity: number }
  | { operation: "RECLASSIFY"; condition: Condition; to_condition: Condition; quantity: number };
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

// Pure private planner; persistence revalidates this exact allocation under the
// owner -> stock -> listing -> reservation -> FIFO lot locks. No cost averaging.
export function planInventory(state: InventoryState, operation: Operation) {
  const owned = state.lots.reduce((sum, lot) => sum + lot.quantity, 0);
  if (!Number.isInteger(state.keep) || state.keep < 0 || state.keep > 1_000_000 || owned > 1_000_000 || state.lots.some(l => !Number.isInteger(l.quantity) || !Number.isInteger(l.pinned) || l.pinned < 0 || l.quantity < l.pinned)) throw new Error("INVENTORY_INVARIANT");
  const budgets = new Map<Condition, number>();
  let reserved = 0;
  for (const lot of state.lots) {
    reserved += lot.pinned;
    budgets.set(lot.condition, (budgets.get(lot.condition) ?? 0) + lot.quantity - lot.pinned);
  }
  let offered = 0;
  for (const [condition, quantity] of Object.entries(state.offered)) {
    if (!Number.isInteger(quantity) || quantity < 0) throw new Error("INVENTORY_INVARIANT");
    offered += quantity;
    budgets.set(condition as Condition, (budgets.get(condition as Condition) ?? 0) - quantity);
  }
  if ([...budgets.values()].some(q => q < 0)) throw new Error("INVENTORY_INVARIANT");
  const keepFree = Math.max(0, owned - state.keep);
  const free = operation.operation === "TRIM" ? [...budgets.values()].reduce((a, b) => a + b, 0) : budgets.get(operation.condition) ?? 0;
  const available = operation.operation === "RECLASSIFY" ? free : Math.min(free, keepFree);
  const quantity = operation.operation === "TRIM" ? available : operation.quantity;
  if (!Number.isInteger(quantity) || quantity < 0 || quantity > available) throw new Error("STOCK_PROTECTED");
  if (operation.operation === "RECLASSIFY" && operation.condition === operation.to_condition) throw new Error("VALIDATION");
  const allocations: { lot_id: string; quantity: number }[] = [];
  let remaining = quantity;
  const lots = state.lots.filter(l => operation.operation === "TRIM" || l.condition === operation.condition)
    .sort((a, b) => compare(a.acquired_at, b.acquired_at) || compare(a.fifo_tie_id, b.fifo_tie_id) || compare(a.id, b.id));
  for (const lot of lots) {
    const take = Math.min(remaining, lot.quantity - lot.pinned, budgets.get(lot.condition) ?? 0);
    if (take > 0) {
      allocations.push({ lot_id: lot.id, quantity: take });
      budgets.set(lot.condition, budgets.get(lot.condition)! - take);
      remaining -= take;
    }
  }
  if (remaining !== 0) throw new Error("INVENTORY_INVARIANT");
  return { owned, keep: state.keep, offered, reserved, removable: quantity,
    retained: operation.operation === "RECLASSIFY" ? owned : owned - quantity, allocations };
}
