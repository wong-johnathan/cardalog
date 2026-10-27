// Pure realized-gross accounting. No persistence, no floats, no clamping.
// All monetary values are integer USD cents transported as base-10 strings.
// Source cost nullable = UNKNOWN (effective 0, defaulted); explicit zero =
// RECORDED_ZERO (effective 0, NOT defaulted). Gross may be negative.

export type CostProvenance = "UNKNOWN" | "RECORDED_ZERO" | "RECORDED";
export type CostSnapshot = Readonly<{ source_unit_cost_cents: string | null; cost_provenance: CostProvenance }>;
export type AllocationCostLine = CostSnapshot & Readonly<{ quantity: number }>;
export type SaleRecognition = Readonly<{
  proceeds_cents: string;
  effective_cost_cents: string;
  gross_cents: string;
  recorded_quantity: number;
  defaulted_quantity: number;
}>;

const CENTS = /^(0|[1-9][0-9]*)$/;
function big(value: string): bigint {
  if (!CENTS.test(value)) throw new Error("INVALID_CENTS");
  return BigInt(value);
}
function str(value: bigint): string { return value.toString(); }

function assertQuantity(value: number): number {
  if (!Number.isInteger(value) || value < 1 || value > 1_000_000) throw new Error("INVALID_QUANTITY");
  return value;
}

export function sumCents(values: readonly string[]): string {
  return str(values.reduce((acc, v) => acc + big(v), 0n));
}
export function mulCents(count: number, cents: string): string {
  return str(BigInt(assertQuantity(count)) * big(cents));
}
export function subCents(minuend: string, subtrahend: string): string {
  return str(big(minuend) - big(subtrahend));
}

// UNKNOWN (null) yields effective 0 and is defaulted; explicit zero is recorded.
export function effectiveUnitCostCents(line: CostSnapshot): string {
  return line.source_unit_cost_cents === null ? "0" : big(line.source_unit_cost_cents).toString();
}
export function isDefaulted(line: CostSnapshot): boolean {
  return line.source_unit_cost_cents === null || line.cost_provenance === "UNKNOWN";
}

// Gross P/L for one completed sale: proceeds - effective cost, never clamped.
export function recognizeSale(lines: readonly AllocationCostLine[], agreedUnitPriceCents: string): SaleRecognition {
  const price = big(agreedUnitPriceCents);
  if (price < 0n || price > 1_000_000_000n) throw new Error("INVALID_PRICE");
  let totalQuantity = 0;
  let effective = 0n;
  let recorded = 0;
  let defaulted = 0;
  for (const line of lines) {
    const q = assertQuantity(line.quantity);
    const cost = big(effectiveUnitCostCents(line));
    totalQuantity += q;
    effective += BigInt(q) * cost;
    if (isDefaulted(line)) defaulted += q; else recorded += q;
  }
  if (totalQuantity > 1_000_000) throw new Error("INVALID_QUANTITY");
  const proceeds = BigInt(totalQuantity) * price;
  return {
    proceeds_cents: str(proceeds),
    effective_cost_cents: str(effective),
    gross_cents: str(proceeds - effective),
    recorded_quantity: recorded,
    defaulted_quantity: defaulted,
  };
}

// Buyer's own lot: agreed price is the recorded acquisition cost, never the
// seller's historical basis. Zero price is RECORDED_ZERO (explicit, not defaulted).
export function buyerAcquisition(quantity: number, agreedUnitPriceCents: string) {
  const q = assertQuantity(quantity);
  const price = big(agreedUnitPriceCents);
  if (price < 0n || price > 1_000_000_000n) throw new Error("INVALID_PRICE");
  return {
    quantity: q,
    unit_cost_cents: str(price),
    cost_provenance: (price === 0n ? "RECORDED_ZERO" : "RECORDED") as "RECORDED" | "RECORDED_ZERO",
  };
}
