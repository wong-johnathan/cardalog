import { describe, expect, it } from "vitest";
import {
  AddLotRequestSchema, CorrectCostRequestSchema, KeepRequestSchema,
  InventoryPreviewRequestSchema, InventoryCommitRequestSchema, PrivateLotSchema,
  ValuationPositionSchema, InventoryValuationSchema,
} from "../../../src/contracts/inventory";

const id = "3c6bd970-cb42-4f7c-bbcf-403c03a8b6b9";
const usd = (amount_cents: string) => ({ amount_cents, currency: "USD" });
const add = { variant_id: id, condition: "NM", quantity: 2, expected_stock_version: 0, idempotency_key: " Add " };
const unknown = { unit_cost: null, cost_provenance: "UNKNOWN" };

describe("frozen B3 inventory transport", () => {
  it("accepts omitted acquisition cost without inventing a recorded zero", () => {
    expect(AddLotRequestSchema.parse(add)).toEqual(add);
    expect(AddLotRequestSchema.parse({ ...add, cost: unknown }).cost).toEqual(unknown);
    expect(AddLotRequestSchema.parse({ ...add, cost: { unit_cost: usd("0"), cost_provenance: "RECORDED_ZERO" } }).cost?.cost_provenance).toBe("RECORDED_ZERO");
  });
  it.each([undefined, null, "", "near mint", "POOR"])("requires explicit normalized condition %s", (condition) => {
    expect(AddLotRequestSchema.safeParse({ ...add, condition }).success).toBe(false);
  });
  it.each([-1, 0, 1.5, "2", 1_000_001, Number.NaN])("rejects invalid add quantity %s", (quantity) => {
    expect(AddLotRequestSchema.safeParse({ ...add, quantity }).success).toBe(false);
  });
  it("preserves inclusive approved quantity and cost boundaries", () => {
    expect(AddLotRequestSchema.safeParse({ ...add, quantity: 1_000_000, cost: { unit_cost: usd("1000000000"), cost_provenance: "RECORDED" } }).success).toBe(true);
    for (const amount of ["-1", "1.01", "1e2", "01", "1000000001"]) {
      expect(AddLotRequestSchema.safeParse({ ...add, cost: { unit_cost: usd(amount), cost_provenance: "RECORDED" } }).success).toBe(false);
    }
    expect(AddLotRequestSchema.safeParse({ ...add, cost: { unit_cost: { amount_cents: "1", currency: "EUR" }, cost_provenance: "RECORDED" } }).success).toBe(false);
  });
  it("rejects caller authority, FIFO overrides, extra fields and invalid keys/versions", () => {
    for (const extra of [{ user_id: id }, { principal_id: id }, { acquired_at: "2026-10-25T00:00:00Z" }, { fifo_tie_id: id }, { expected_stock_version: -1 }, { idempotency_key: "é".repeat(65) }]) {
      expect(AddLotRequestSchema.safeParse({ ...add, ...extra }).success).toBe(false);
    }
  });
  it("keeps zero keep distinct from null inheritance", () => {
    const base = { variant_id: id, expected_stock_version: 0, idempotency_key: "keep" };
    expect(KeepRequestSchema.parse({ ...base, keep: 0 }).keep).toBe(0);
    expect(KeepRequestSchema.parse({ ...base, keep: null }).keep).toBeNull();
    expect(KeepRequestSchema.safeParse(base).success).toBe(false);
    expect(KeepRequestSchema.safeParse({ ...base, keep: 1_000_001 }).success).toBe(false);
  });
  it("requires versioned confirmed corrections with explicit provenance and reason", () => {
    const correction = { lot_id: id, expected_lot_version: 0, expected_cost_version: 0, expected_stock_version: 0, cost: unknown, reason: "Correct entry", preview_token: "signed", idempotency_key: "cost" };
    expect(CorrectCostRequestSchema.safeParse(correction).success).toBe(true);
    expect(CorrectCostRequestSchema.safeParse({ ...correction, reason: "  " }).success).toBe(false);
    expect(CorrectCostRequestSchema.safeParse({ ...correction, cost: { unit_cost: null, cost_provenance: "RECORDED_ZERO" } }).success).toBe(false);
    expect(CorrectCostRequestSchema.safeParse({ ...correction, reconcile_pending: true }).success).toBe(false);
  });
  it("freezes separate trim/remove/reclassify previews and original-token commit", () => {
    const base = { variant_id: id, expected_stock_version: 0 };
    expect(InventoryPreviewRequestSchema.safeParse({ ...base, operation: "TRIM" }).success).toBe(true);
    expect(InventoryPreviewRequestSchema.safeParse({ ...base, operation: "REMOVE", condition: "LP", quantity: 1 }).success).toBe(true);
    expect(InventoryPreviewRequestSchema.safeParse({ ...base, operation: "RECLASSIFY", condition: "LP", to_condition: "NM", quantity: 1 }).success).toBe(true);
    expect(InventoryPreviewRequestSchema.safeParse({ ...base, operation: "RECLASSIFY", condition: "NM", to_condition: "NM", quantity: 1 }).success).toBe(false);
    expect(InventoryPreviewRequestSchema.safeParse({ ...base, operation: "REMOVE", quantity: 1 }).success).toBe(false);
    expect(InventoryCommitRequestSchema.parse({ preview_token: " original ", idempotency_key: " key " }).preview_token).toBe(" original ");
    expect(InventoryCommitRequestSchema.safeParse({ preview_token: "", idempotency_key: "x" }).success).toBe(false);
  });
  it("retains zero-quantity historical lots and immutable FIFO identity in owner DTO", () => {
    const lot = { id, variant_id: id, condition: "DAMAGED", quantity: 0, cost: unknown, acquired_at: "2026-10-25T00:00:00Z", fifo_tie_id: id, version: 1, cost_version: 0 };
    expect(PrivateLotSchema.parse(lot)).toEqual(lot);
    expect(PrivateLotSchema.safeParse({ ...lot, quantity: -1 }).success).toBe(false);
  });
  it("keeps valuation input cost/proceeds-free and quote provenance explicit", () => {
    const position = { variant_id: id, quantity: 7, reference: { value_cents: "1500", currency: "USD", source: "fixture", quote_type: "market", source_scope: "finish", as_of: "2026-10-25T00:00:00Z", freshness: "CURRENT", mapping: "EXACT" } };
    expect(ValuationPositionSchema.parse(position)).toEqual(position);
    expect(ValuationPositionSchema.safeParse({ ...position, cost: usd("1000") }).success).toBe(false);
    expect(ValuationPositionSchema.safeParse({ ...position, sale_proceeds: usd("7500") }).success).toBe(false);
    expect(ValuationPositionSchema.safeParse({ ...position, reference: null }).success).toBe(true);
  });
  it("represents unavailable as null, empty as zero, and stale separately", () => {
    const summary = { status: "UNAVAILABLE", current_value: null, stale_value: usd("6000"), total_quantity: 4, priced_quantity: 0, stale_quantity: 4, unvalued_quantity: 0, references: [] };
    expect(InventoryValuationSchema.parse(summary)).toEqual(summary);
    expect(InventoryValuationSchema.safeParse({ ...summary, proceeds: usd("7500") }).success).toBe(false);
    expect(InventoryValuationSchema.safeParse({ status: "EMPTY", current_value: usd("0"), stale_value: null, total_quantity: 0, priced_quantity: 0, stale_quantity: 0, unvalued_quantity: 0, references: [] }).success).toBe(true);
  });
});
