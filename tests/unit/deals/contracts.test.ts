import { describe, expect, test } from "vitest";
import {
  AdjustPreviewRequestSchema, CancelRequestSchema, ConfirmRequestSchema,
  CostCorrectionPreviewRequestSchema, FinancialCorrectionRequestSchema,
  ReservePreviewRequestSchema, ReserveRequestSchema,
} from "../../../src/contracts/deals";

const key = "deal-key";
const listing = "00000000-0000-4000-8000-000000000001";
const reservation = "00000000-0000-4000-8000-000000000002";
const lot = "00000000-0000-4000-8000-000000000003";
const buyer = "00000000-0000-4000-8000-000000000004";

describe("deals contract boundary matrix", () => {
  test("reserve preview request accepts valid shape", () => {
    expect(ReservePreviewRequestSchema.safeParse({
      listing_id: listing, buyer_id: buyer, quantity: 3, agreed_unit_price_cents: "2500",
      expected_listing_version: 0, expected_stock_version: 0,
    }).success).toBe(true);
  });
  test("reserve preview rejects extra fields, negative/float price, zero quantity", () => {
    expect(ReservePreviewRequestSchema.safeParse({
      listing_id: listing, buyer_id: buyer, quantity: 3, agreed_unit_price_cents: "2500",
      expected_listing_version: 0, expected_stock_version: 0, owner: "x",
    }).success).toBe(false);
    expect(ReservePreviewRequestSchema.safeParse({
      listing_id: listing, buyer_id: buyer, quantity: 3, agreed_unit_price_cents: "-5",
      expected_listing_version: 0, expected_stock_version: 0,
    }).success).toBe(false);
    expect(ReservePreviewRequestSchema.safeParse({
      listing_id: listing, buyer_id: buyer, quantity: 0, agreed_unit_price_cents: "2500",
      expected_listing_version: 0, expected_stock_version: 0,
    }).success).toBe(false);
    expect(ReservePreviewRequestSchema.safeParse({
      listing_id: listing, buyer_id: buyer, quantity: 3, agreed_unit_price_cents: "25.50",
      expected_listing_version: 0, expected_stock_version: 0,
    }).success).toBe(false);
  });
  test("reserve commit requires token + key", () => {
    expect(ReserveRequestSchema.safeParse({ preview_token: "t", idempotency_key: key }).success).toBe(true);
    expect(ReserveRequestSchema.safeParse({ idempotency_key: key }).success).toBe(false);
  });
  test("adjust preview request", () => {
    expect(AdjustPreviewRequestSchema.safeParse({
      reservation_id: reservation, quantity: 2, expected_reservation_version: 1, expected_stock_version: 2,
    }).success).toBe(true);
  });
  test("cancel and confirm requests validate versions and price", () => {
    expect(CancelRequestSchema.safeParse({ reservation_id: reservation, expected_version: 1, idempotency_key: key }).success).toBe(true);
    expect(ConfirmRequestSchema.safeParse({
      reservation_id: reservation, expected_version: 1, confirmed_quantity: 2,
      confirmed_unit_price_cents: "2500", idempotency_key: key,
    }).success).toBe(true);
    expect(ConfirmRequestSchema.safeParse({
      reservation_id: reservation, expected_version: 1, confirmed_quantity: 2,
      confirmed_unit_price_cents: "0", idempotency_key: key,
    }).success).toBe(true);
  });
  test("cost correction preview requires cost + reason", () => {
    expect(CostCorrectionPreviewRequestSchema.safeParse({
      lot_id: lot, expected_stock_version: 1, expected_lot_version: 1, expected_cost_version: 1,
      cost: { unit_cost: { amount_cents: "2200", currency: "USD" }, cost_provenance: "RECORDED" },
      reason: "reprice",
    }).success).toBe(true);
    expect(CostCorrectionPreviewRequestSchema.safeParse({
      lot_id: lot, expected_stock_version: 1, expected_lot_version: 1, expected_cost_version: 1,
      cost: { unit_cost: null, cost_provenance: "UNKNOWN" }, reason: " ",
    }).success).toBe(false);
  });
  test("financial correction requires audited snapshot", () => {
    expect(FinancialCorrectionRequestSchema.safeParse({
      ledger_entry_id: lot, reason: "adjust gross",
      after: { proceeds_cents: "7500", cost_cents: "4000", gross_cents: "3500" },
      idempotency_key: key,
    }).success).toBe(true);
  });
  test("idempotency key 128-byte boundary enforced by shared schema", () => {
    expect(ReserveRequestSchema.safeParse({ preview_token: "t", idempotency_key: "x".repeat(129) }).success).toBe(false);
    expect(ReserveRequestSchema.safeParse({ preview_token: "t", idempotency_key: "x".repeat(128) }).success).toBe(true);
  });
});
