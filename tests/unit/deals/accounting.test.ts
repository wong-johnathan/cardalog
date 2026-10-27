import { describe, expect, test } from "vitest";
import {
  buyerAcquisition, effectiveUnitCostCents, isDefaulted, mulCents,
  recognizeSale, subCents, sumCents,
  type AllocationCostLine,
} from "../../../finance/ledger/accounting";

const recorded = (source_unit_cost_cents: string, cost_provenance: "RECORDED" | "RECORDED_ZERO" = "RECORDED") => ({ source_unit_cost_cents, cost_provenance });
const unknown = () => ({ source_unit_cost_cents: null, cost_provenance: "UNKNOWN" as const });

describe("ledger accounting integer-cents arithmetic", () => {
  test("E1/AC-054: 2@10 + 3@20 + 1 unknown + 1 zero, FIFO sale 3@25 → proceeds 75, cost 40, gross 35", () => {
    const lines: AllocationCostLine[] = [
      { quantity: 2, ...recorded("1000") },
      { quantity: 1, ...recorded("2000") },
    ];
    expect(recognizeSale(lines, "2500")).toEqual({
      proceeds_cents: "7500", effective_cost_cents: "4000", gross_cents: "3500",
      recorded_quantity: 3, defaulted_quantity: 0,
    });
  });

  test("AC-054: known 20 sold at 15 → gross loss -5, never clamped", () => {
    const r = recognizeSale([{ quantity: 1, ...recorded("2000") }], "1500");
    expect(r.gross_cents).toBe("-500");
    expect(r.effective_cost_cents).toBe("2000");
  });

  test("AC-056/057 (E3): 2@20 + 1 unknown + 1 zero sold at 15 each → proceeds 60, cost 40, gross +20", () => {
    const lines: AllocationCostLine[] = [
      { quantity: 2, ...recorded("2000") },
      { quantity: 1, ...unknown() },
      { quantity: 1, ...recorded("0", "RECORDED_ZERO") },
    ];
    expect(recognizeSale(lines, "1500")).toEqual({
      proceeds_cents: "6000", effective_cost_cents: "4000", gross_cents: "2000",
      recorded_quantity: 3, defaulted_quantity: 1,
    });
  });

  test("AC-057: all-unknown sale 2@12 → proceeds 24, effective cost 0, gross +24, defaulted 2", () => {
    const r = recognizeSale([{ quantity: 2, ...unknown() }], "1200");
    expect(r).toEqual({
      proceeds_cents: "2400", effective_cost_cents: "0", gross_cents: "2400",
      recorded_quantity: 0, defaulted_quantity: 2,
    });
  });

  test("AC-057/E5: unknown copy sold at 0.50 → proceeds 50, cost 0, gross +50, defaulted", () => {
    const r = recognizeSale([{ quantity: 1, ...unknown() }], "50");
    expect(r.gross_cents).toBe("50");
    expect(r.defaulted_quantity).toBe(1);
    expect(r.recorded_quantity).toBe(0);
  });

  test("E6: 500 unknown copies sold at 0.50 → proceeds 25000, cost 0, gross +25000", () => {
    const r = recognizeSale([{ quantity: 500, ...unknown() }], "50");
    expect(r.proceeds_cents).toBe("25000");
    expect(r.effective_cost_cents).toBe("0");
    expect(r.gross_cents).toBe("25000");
  });

  test("UNKNOWN effective0/default true is distinct from recorded0/default false", () => {
    expect(effectiveUnitCostCents(unknown())).toBe("0");
    expect(isDefaulted(unknown())).toBe(true);
    const zero = recorded("0", "RECORDED_ZERO");
    expect(effectiveUnitCostCents(zero)).toBe("0");
    expect(isDefaulted(zero)).toBe(false);
  });

  test("buyer acquisition uses agreed price, never seller basis; zero price is RECORDED_ZERO", () => {
    expect(buyerAcquisition(3, "2500")).toEqual({
      quantity: 3, unit_cost_cents: "2500", cost_provenance: "RECORDED",
    });
    expect(buyerAcquisition(2, "0")).toEqual({
      quantity: 2, unit_cost_cents: "0", cost_provenance: "RECORDED_ZERO",
    });
  });

  test("bigint-safe aggregate cents beyond JS safe integer (unit bound 1e9, aggregate up to 1e15)", () => {
    const r = recognizeSale([{ quantity: 1_000_000, ...recorded("1000000000") }], "1000000000");
    expect(r.proceeds_cents).toBe("1000000000000000");
    expect(r.effective_cost_cents).toBe("1000000000000000");
    expect(r.gross_cents).toBe("0");
    expect(mulCents(1_000_000, "1000000000")).toBe("1000000000000000");
    // A signed loss stays exact through subtraction.
    expect(subCents("1000000000000000", "1000000000000001")).toBe("-1");
  });

  test("helpers reject invalid inputs rather than coercing", () => {
    expect(() => recognizeSale([{ quantity: 0, ...recorded("100") }], "100")).toThrow();
    expect(() => recognizeSale([{ quantity: 1, ...recorded("-5") }], "100")).toThrow();
    expect(() => recognizeSale([{ quantity: 1, ...recorded("1.5") }], "100")).toThrow();
    expect(() => sumCents(["10", "bad"])).toThrow();
    expect(() => subCents("10", "20")).not.toThrow();
    expect(subCents("10", "20")).toBe("-10");
  });
});
