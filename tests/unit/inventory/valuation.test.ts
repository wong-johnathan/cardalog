import { describe, expect, it } from "vitest";
import { calculateInventoryValuation } from "../../../finance/valuation";
import type { InventoryReference, ValuationPosition } from "../../../src/contracts/inventory";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const quote = (value: string | null = "1500", overrides: Partial<InventoryReference> = {}): InventoryReference => ({
  value_cents: value, currency: "USD", source: "synthetic", quote_type: "reference",
  source_scope: "finish-only", as_of: "2026-10-27T00:00:00.000Z", freshness: "CURRENT", mapping: "EXACT", ...overrides,
});
const position = (quantity: number, reference: InventoryReference | null = quote(), n = 1): ValuationPosition => ({ variant_id: id(n), quantity, reference });
const money = (amount_cents: string) => ({ amount_cents, currency: "USD" });

describe("owner-private current-reference valuation", () => {
  it("E1 values all seven remaining units once, independently of acquisition cost and commitments", () => {
    // L1=2@$10, L2=3@$20, L3=1 unknown, L4=1@$0 share ONE variant.
    // Adapter aggregates quantities, not costs or the two listed/reserved units.
    expect(calculateInventoryValuation([position(7)])).toEqual({
      status: "COMPLETE", current_value: money("10500"), stale_value: null,
      total_quantity: 7, priced_quantity: 7, stale_quantity: 0, unvalued_quantity: 0,
      references: [{ variant_id: id(1), reference: quote() }],
    });
    expect(calculateInventoryValuation([position(4)]).current_value).toEqual(money("6000"));
    expect(calculateInventoryValuation([position(3)]).current_value).toEqual(money("4500"));
  });

  it("E2 refresh changes initial105→126 and remaining60→72, without cost or P/L inputs", () => {
    expect(calculateInventoryValuation([position(7, quote("1800"))]).current_value).toEqual(money("12600"));
    expect(calculateInventoryValuation([position(4, quote("1800"))]).current_value).toEqual(money("7200"));
    const unpriced = calculateInventoryValuation([position(4, null)]);
    expect(unpriced).toMatchObject({ status: "UNAVAILABLE", current_value: null, total_quantity: 4, unvalued_quantity: 4 });
    // Exact $45/3-of-4 oracle, using independently mapped variants, NOT lot quotes.
    const partial = calculateInventoryValuation([position(3), position(1, null, 2)]);
    expect(partial).toMatchObject({ status: "PARTIAL", current_value: money("4500"), total_quantity: 4, priced_quantity: 3, unvalued_quantity: 1 });
    expect(calculateInventoryValuation([position(1)]).current_value).toEqual(money("1500")); // explicit-zero acquisition still quotes $15
  });

  it("E6 values1000@$0.80 at800, remaining500 at400, never650 proceeds hybrid", () => {
    expect(calculateInventoryValuation([position(1000, quote("80"))]).current_value).toEqual(money("80000"));
    const remaining = calculateInventoryValuation([position(500, quote("80"))]);
    expect(remaining.current_value).toEqual(money("40000"));
    expect(Object.keys(remaining).some(k => /cost|profit|proceeds|gross/i.test(k))).toBe(false);
  });

  it("distinguishes empty zero, eligible quote zero, null and stale-only unavailable", () => {
    expect(calculateInventoryValuation([])).toMatchObject({ status: "EMPTY", current_value: money("0"), stale_value: null, total_quantity: 0 });
    expect(calculateInventoryValuation([position(0)])).toMatchObject({ status: "EMPTY", current_value: money("0") });
    expect(calculateInventoryValuation([position(1, quote("0"))])).toMatchObject({ status: "COMPLETE", current_value: money("0"), priced_quantity: 1 });
    expect(calculateInventoryValuation([position(1, quote(null))])).toMatchObject({ status: "UNAVAILABLE", current_value: null, unvalued_quantity: 1 });
    expect(calculateInventoryValuation([position(2, quote("1500", { freshness: "STALE" }))])).toMatchObject({ status: "UNAVAILABLE", current_value: null, stale_value: money("3000"), priced_quantity: 0, stale_quantity: 2, unvalued_quantity: 0 });
  });

  it.each([
    { currency: "EUR" }, { mapping: "AMBIGUOUS" }, { mapping: "UNMAPPED" },
  ] as Partial<InventoryReference>[])("excludes ineligible references %j while preserving native provenance", overrides => {
    const reference = quote("9000", overrides);
    const result = calculateInventoryValuation([position(2, reference)]);
    expect(result).toMatchObject({ status: "UNAVAILABLE", current_value: null, stale_value: null, unvalued_quantity: 2 });
    expect(result.references).toEqual([{ variant_id: id(1), reference }]);
  });

  it("keeps current/stale/missing buckets disjoint and reconciled", () => {
    const result = calculateInventoryValuation([position(2), position(3, quote("800", { freshness: "STALE" }), 2), position(4, null, 3)]);
    expect(result).toMatchObject({ status: "PARTIAL", current_value: money("3000"), stale_value: money("2400"), total_quantity: 9, priced_quantity: 2, stale_quantity: 3, unvalued_quantity: 4 });
    expect(result.priced_quantity + result.stale_quantity + result.unvalued_quantity).toBe(result.total_quantity);
  });

  it("keeps cents exact above JS safe integer and does not mutate input", () => {
    const positions = Object.freeze([Object.freeze(position(1_000_000, Object.freeze(quote("9007199254740993"))))]);
    expect(calculateInventoryValuation(positions).current_value).toEqual(money("9007199254740993000000"));
  });

  it("rejects duplicate variants, malformed quantities/cents and financial input fields", () => {
    expect(() => calculateInventoryValuation([position(1), position(2)])).toThrow("DUPLICATE_VARIANT");
    for (const quantity of [-1, 0.5, 1_000_001, NaN]) expect(() => calculateInventoryValuation([position(quantity)])).toThrow();
    for (const cents of ["-1", "1.01", "01", "", "1e3"]) expect(() => calculateInventoryValuation([position(1, quote(cents))])).toThrow();
    expect(() => calculateInventoryValuation([{ ...position(1), proceeds: "25000" } as ValuationPosition])).toThrow();
  });
});
