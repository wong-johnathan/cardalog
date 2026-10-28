import {
  InventoryValuationSchema, ValuationPositionSchema,
  type InventoryValuation, type ValuationPosition,
} from "../src/contracts/inventory";

// Pure owner-private reference valuation. Acquisition costs, commitments, sale
// proceeds and gross profit are deliberately absent from this input boundary.
// Persisted read adapters, not callers, establish source eligibility/freshness.
export function calculateInventoryValuation(positions: readonly ValuationPosition[]): InventoryValuation {
  const seen = new Set<string>();
  let total = 0, priced = 0, stale = 0, unvalued = 0;
  let currentCents = 0n, staleCents = 0n;
  const references: InventoryValuation["references"] = [];
  for (const raw of positions) {
    const { variant_id, quantity, reference } = ValuationPositionSchema.parse(raw);
    if (seen.has(variant_id)) throw new Error("DUPLICATE_VARIANT");
    seen.add(variant_id);
    total += quantity;
    if (!Number.isSafeInteger(total)) throw new Error("QUANTITY_LIMIT");
    references.push({ variant_id, reference });
    if (!reference || reference.currency !== "USD" || reference.mapping !== "EXACT" || reference.value_cents === null) {
      unvalued += quantity;
    } else if (reference.freshness === "STALE") {
      stale += quantity;
      staleCents += BigInt(reference.value_cents) * BigInt(quantity);
    } else {
      priced += quantity;
      currentCents += BigInt(reference.value_cents) * BigInt(quantity);
    }
  }
  return InventoryValuationSchema.parse({
    status: total === 0 ? "EMPTY" : priced === total ? "COMPLETE" : priced > 0 ? "PARTIAL" : "UNAVAILABLE",
    current_value: total === 0 || priced > 0 ? { amount_cents: currentCents.toString(), currency: "USD" } : null,
    stale_value: stale > 0 ? { amount_cents: staleCents.toString(), currency: "USD" } : null,
    total_quantity: total, priced_quantity: priced, stale_quantity: stale, unvalued_quantity: unvalued,
    references,
  });
}
