import { describe, expect, it } from "vitest";
import {
  MoneySchema, UnitMoneySchema, CostSchema, IdempotencyKeySchema,
  SourceIdentitySchema, UtcInstantSchema, QuantitySchema, ViewQuerySchema,
  canonicalPayload, privateHeaders, ErrorEnvelopeSchema,
} from "../../src/contracts/common";

describe("USD integer transport", () => {
  it("preserves large signed cents through JSON with no Number conversion", () => {
    const money = MoneySchema.parse({ amount_cents: "-9007199254740993", currency: "USD" });
    expect(JSON.parse(JSON.stringify(money))).toEqual(money);
  });
  it.each(["1.0", "1e2", "+1", "01", "-0", " 1", "", 10])("rejects noncanonical cents %s", (amount_cents) => {
    expect(MoneySchema.safeParse({ amount_cents, currency: "USD" }).success).toBe(false);
  });
  it("rejects non-USD, excess fields, negatives and unit overflow", () => {
    for (const input of [
      { amount_cents: "0", currency: "EUR" },
      { amount_cents: "1", currency: "USD", cost: "secret" },
      { amount_cents: "-1", currency: "USD" },
      { amount_cents: "1000000001", currency: "USD" },
    ]) expect(UnitMoneySchema.safeParse(input).success).toBe(false);
    expect(UnitMoneySchema.parse({ amount_cents: "1000000000", currency: "USD" }).amount_cents).toBe("1000000000");
  });
  it("distinguishes unknown, explicit zero and recorded positive costs", () => {
    for (const cost of [
      { unit_cost: null, cost_provenance: "UNKNOWN" },
      { unit_cost: { amount_cents: "0", currency: "USD" }, cost_provenance: "RECORDED_ZERO" },
      { unit_cost: { amount_cents: "1", currency: "USD" }, cost_provenance: "RECORDED" },
    ]) expect(CostSchema.safeParse(cost).success).toBe(true);
    expect(CostSchema.safeParse({ unit_cost: null, cost_provenance: "RECORDED_ZERO" }).success).toBe(false);
    expect(CostSchema.safeParse({ unit_cost: { amount_cents: "0", currency: "USD" }, cost_provenance: "RECORDED" }).success).toBe(false);
  });
});

describe("strict identities, query and request primitives", () => {
  it("bounds keys by UTF8 bytes and preserves case and whitespace", () => {
    expect(IdempotencyKeySchema.parse(" AbC ")).toBe(" AbC ");
    expect(IdempotencyKeySchema.safeParse("é".repeat(64)).success).toBe(true);
    expect(IdempotencyKeySchema.safeParse("é".repeat(65)).success).toBe(false);
    expect(IdempotencyKeySchema.safeParse("").success).toBe(false);
  });
  it("preserves opaque source IDs", () => {
    expect(SourceIdentitySchema.parse({ game: "GA", source: "index", source_id: "0001/x" }).source_id).toBe("0001/x");
  });
  it("accepts actual UTC instants, not offsets or impossible dates", () => {
    expect(UtcInstantSchema.safeParse("2026-10-25T00:00:00Z").success).toBe(true);
    expect(UtcInstantSchema.safeParse("2026-02-30T00:00:00Z").success).toBe(false);
    expect(UtcInstantSchema.safeParse("2026-10-25T00:00:00+01:00").success).toBe(false);
  });
  it.each([-1, 0, 1.5, 1000001, "1"])("rejects invalid positive quantity %s", (input) => {
    expect(QuantitySchema.safeParse(input).success).toBe(false);
  });
  it("keeps explicit ALL distinct from absent game and rejects unknown query fields", () => {
    expect(ViewQuerySchema.parse({ game: "ALL", page: 1 }).game).toBe("ALL");
    expect(ViewQuerySchema.parse({}).game).toBeUndefined();
    expect(ViewQuerySchema.safeParse({ game: "POCKET" }).success).toBe(false);
    expect(ViewQuerySchema.safeParse({ cost: "secret" }).success).toBe(false);
  });
  it("canonicalizes validated JSON object order without losing null/0/token bytes", () => {
    expect(canonicalPayload({ z: null, b: 0, a: " AbC " })).toBe('{"a":" AbC ","b":0,"z":null}');
    expect(canonicalPayload({ b: [2, 1], a: { z: 1, a: 2 } })).toBe(canonicalPayload({ a: { a: 2, z: 1 }, b: [2, 1] }));
    expect(() => canonicalPayload({ bad: undefined })).toThrow();
    expect(() => canonicalPayload({ bad: Number.NaN })).toThrow();
  });
  it("exports no-store headers and a safe strict error envelope", () => {
    expect(privateHeaders["Cache-Control"]).toBe("private, no-store");
    expect(ErrorEnvelopeSchema.safeParse({ ok: false, error: { code: "CONFLICT", request_id: "3c6bd970-cb42-4f7c-bbcf-403c03a8b6b9", seller_cost: "123" } }).success).toBe(false);
    expect(ErrorEnvelopeSchema.safeParse({ ok: false, error: { code: "CONFLICT", request_id: "3c6bd970-cb42-4f7c-bbcf-403c03a8b6b9" } }).success).toBe(true);
  });
});
