import { z } from "zod";
import {
  ConditionSchema, CostSchema, IdSchema, IdempotencyKeySchema,
  QuantitySchema, UtcInstantSchema, VersionSchema,
} from "./common";

// Deals domain transports. Seller-private preview/revision/ledger DTOs are
// OWNER-PRIVATE and must never be reused for buyer/public/shared/export/AI
// projections. Caller identity, FIFO ordering and recipe scope are server-derived.

const PreviewTokenSchema = z.string().min(1);
const ReasonSchema = z.string().refine((value) => value.trim().length > 0, "Reason required");
const CENTS_PATTERN = /^(0|[1-9][0-9]*)$/;
// Guard BigInt so malformed amounts return a validation failure, never a thrown
// SyntaxError that escapes safeParse (see the B3 common-CostSchema lesson).
const AgreedPriceSchema = z.string().refine((value) => {
  if (!CENTS_PATTERN.test(value)) return false;
  try { return BigInt(value) <= 1_000_000_000n; } catch { return false; }
}, "Agreed unit price must be an integer between 0 and 1000000000 cents");

// --- Seller reserve preview -------------------------------------------------

export const ReservePreviewRequestSchema = z.strictObject({
  listing_id: IdSchema,
  buyer_id: IdSchema,
  quantity: QuantitySchema,
  agreed_unit_price_cents: AgreedPriceSchema,
  expected_listing_version: VersionSchema,
  expected_stock_version: VersionSchema,
});
// Seller-only allocation line: exact lot/condition/cost/version, never buyer-visible.
export const DealAllocationSchema = z.strictObject({
  lot_id: IdSchema, condition: ConditionSchema, quantity: QuantitySchema,
  source_unit_cost_cents: z.string().nullable(),
  cost_provenance: z.enum(["UNKNOWN", "RECORDED_ZERO", "RECORDED"]),
  effective_unit_cost_cents: z.string(),
  defaulted: z.boolean(),
  expected_lot_version: VersionSchema, expected_cost_version: VersionSchema,
});
export const ReservePreviewSchema = z.strictObject({
  listing_id: IdSchema, variant_id: IdSchema, condition: ConditionSchema,
  quantity: QuantitySchema, agreed_unit_price_cents: AgreedPriceSchema,
  stock_version: VersionSchema, listing_version: VersionSchema,
  effective_cost_total_cents: z.string(), recorded_quantity: z.number().int().min(0),
  defaulted_quantity: z.number().int().min(0),
  allocations: z.array(DealAllocationSchema),
  preview_token: PreviewTokenSchema, expires_at: UtcInstantSchema,
});

// --- Reserve -----------------------------------------------------------------

export const ReserveRequestSchema = z.strictObject({
  preview_token: PreviewTokenSchema, idempotency_key: IdempotencyKeySchema,
});
export const PrivateRevisionSchema = z.strictObject({
  revision_id: IdSchema, revision_no: z.number().int().min(1),
  quantity: QuantitySchema, agreed_unit_price_cents: AgreedPriceSchema,
  effective_cost_total_cents: z.string(), recorded_quantity: z.number().int().min(0),
  defaulted_quantity: z.number().int().min(0), cause: z.string().min(1),
  accepted_at: UtcInstantSchema,
});
export const SellerReservationSchema = z.strictObject({
  reservation_id: IdSchema, listing_id: IdSchema, variant_id: IdSchema,
  condition: ConditionSchema, quantity: QuantitySchema,
  agreed_unit_price_cents: AgreedPriceSchema, status: z.enum(["PENDING", "COMPLETED", "CANCELLED"]),
  sold_at: UtcInstantSchema, due_at: UtcInstantSchema, version: VersionSchema,
  current_revision: PrivateRevisionSchema,
});

// --- Quantity adjustment ------------------------------------------------------

export const AdjustPreviewRequestSchema = z.strictObject({
  reservation_id: IdSchema, quantity: QuantitySchema,
  expected_reservation_version: VersionSchema, expected_stock_version: VersionSchema,
});
export const AdjustPreviewSchema = z.strictObject({
  reservation_id: IdSchema, variant_id: IdSchema, condition: ConditionSchema,
  quantity: QuantitySchema, agreed_unit_price_cents: AgreedPriceSchema,
  stock_version: VersionSchema, reservation_version: VersionSchema,
  effective_cost_total_cents: z.string(), recorded_quantity: z.number().int().min(0),
  defaulted_quantity: z.number().int().min(0),
  allocations: z.array(DealAllocationSchema),
  preview_token: PreviewTokenSchema, expires_at: UtcInstantSchema,
});
export const AdjustRequestSchema = z.strictObject({
  preview_token: PreviewTokenSchema, idempotency_key: IdempotencyKeySchema,
});

// --- Party cancel ------------------------------------------------------------

export const CancelRequestSchema = z.strictObject({
  reservation_id: IdSchema, expected_version: VersionSchema, idempotency_key: IdempotencyKeySchema,
});

// --- Buyer confirm -----------------------------------------------------------

export const ConfirmRequestSchema = z.strictObject({
  reservation_id: IdSchema, expected_version: VersionSchema,
  confirmed_quantity: QuantitySchema, confirmed_unit_price_cents: AgreedPriceSchema,
  idempotency_key: IdempotencyKeySchema,
});
// Buyer-safe acquisition: agreed deal terms and own lot only, never seller basis.
export const BuyerAcquisitionSchema = z.strictObject({
  transfer_id: IdSchema, variant_id: IdSchema, condition: ConditionSchema,
  quantity: QuantitySchema, unit_cost_cents: AgreedPriceSchema,
  completed_at: UtcInstantSchema,
});
export const BuyerReservationSchema = z.strictObject({
  reservation_id: IdSchema, status: z.enum(["PENDING", "COMPLETED", "CANCELLED"]),
  version: VersionSchema, quantity: QuantitySchema,
  agreed_unit_price_cents: AgreedPriceSchema, condition: ConditionSchema,
  sold_at: UtcInstantSchema, due_at: UtcInstantSchema,
  completed_cause: z.string().nullable(), acquisition: BuyerAcquisitionSchema.nullable(),
});

// --- Reserved-cost reconciliation (seller only, all-affected) ----------------

export const CostCorrectionPreviewRequestSchema = z.strictObject({
  lot_id: IdSchema, expected_stock_version: VersionSchema,
  expected_lot_version: VersionSchema, expected_cost_version: VersionSchema,
  cost: CostSchema, reason: ReasonSchema,
});
export const AffectedReservationSchema = z.strictObject({
  reservation_id: IdSchema, quantity: QuantitySchema,
  before_cost_total_cents: z.string(), after_cost_total_cents: z.string(),
  expected_version: VersionSchema,
});
export const CostCorrectionPreviewSchema = z.strictObject({
  lot_id: IdSchema, variant_id: IdSchema,
  cost: CostSchema,
  affected: z.array(AffectedReservationSchema),
  preview_token: PreviewTokenSchema, expires_at: UtcInstantSchema,
});
export const CostCorrectionRequestSchema = z.strictObject({
  lot_id: IdSchema, expected_stock_version: VersionSchema,
  expected_lot_version: VersionSchema, expected_cost_version: VersionSchema,
  cost: CostSchema, reason: ReasonSchema,
  preview_token: PreviewTokenSchema, idempotency_key: IdempotencyKeySchema,
});
export const CostCorrectionResultSchema = z.strictObject({
  lot_id: IdSchema, before: CostSchema, after: CostSchema,
  cost_version: VersionSchema, affected_revisions: z.number().int().min(0),
});

// --- Financial correction (completed evidence, audited, no stock replay) -----

export const LedgerSnapshotSchema = z.strictObject({
  proceeds_cents: z.string(), cost_cents: z.string(), gross_cents: z.string(),
});
export const FinancialCorrectionRequestSchema = z.strictObject({
  ledger_entry_id: IdSchema, reason: ReasonSchema,
  after: LedgerSnapshotSchema, idempotency_key: IdempotencyKeySchema,
});
export const FinancialCorrectionResultSchema = z.strictObject({
  ledger_entry_id: IdSchema, before: LedgerSnapshotSchema, after: LedgerSnapshotSchema,
  created_at: UtcInstantSchema,
});

// --- Ledger read model -------------------------------------------------------

export const LedgerEntrySchema = z.strictObject({
  ledger_entry_id: IdSchema, reservation_id: IdSchema.nullable(),
  transfer_id: IdSchema.nullable(), variant_id: IdSchema, condition: ConditionSchema,
  quantity: QuantitySchema, proceeds_cents: z.string(), cost_cents: z.string(),
  gross_cents: z.string(), recorded_quantity: z.number().int().min(0),
  defaulted_quantity: z.number().int().min(0), created_at: UtcInstantSchema,
});

// --- Money envelope is reused from common; deals never exposes MoneySchema
//     beyond the shared envelope where already defined. ----------------------

export type ReservePreviewRequest = Readonly<z.infer<typeof ReservePreviewRequestSchema>>;
export type DealAllocation = Readonly<z.infer<typeof DealAllocationSchema>>;
export type ReservePreview = Readonly<z.infer<typeof ReservePreviewSchema>>;
export type ReserveRequest = Readonly<z.infer<typeof ReserveRequestSchema>>;
export type PrivateRevision = Readonly<z.infer<typeof PrivateRevisionSchema>>;
export type SellerReservation = Readonly<z.infer<typeof SellerReservationSchema>>;
export type AdjustPreviewRequest = Readonly<z.infer<typeof AdjustPreviewRequestSchema>>;
export type AdjustPreview = Readonly<z.infer<typeof AdjustPreviewSchema>>;
export type AdjustRequest = Readonly<z.infer<typeof AdjustRequestSchema>>;
export type CancelRequest = Readonly<z.infer<typeof CancelRequestSchema>>;
export type ConfirmRequest = Readonly<z.infer<typeof ConfirmRequestSchema>>;
export type BuyerAcquisition = Readonly<z.infer<typeof BuyerAcquisitionSchema>>;
export type BuyerReservation = Readonly<z.infer<typeof BuyerReservationSchema>>;
export type CostCorrectionPreviewRequest = Readonly<z.infer<typeof CostCorrectionPreviewRequestSchema>>;
export type AffectedReservation = Readonly<z.infer<typeof AffectedReservationSchema>>;
export type CostCorrectionPreview = Readonly<z.infer<typeof CostCorrectionPreviewSchema>>;
export type CostCorrectionRequest = Readonly<z.infer<typeof CostCorrectionRequestSchema>>;
export type CostCorrectionResult = Readonly<z.infer<typeof CostCorrectionResultSchema>>;
export type LedgerSnapshot = Readonly<z.infer<typeof LedgerSnapshotSchema>>;
export type FinancialCorrectionRequest = Readonly<z.infer<typeof FinancialCorrectionRequestSchema>>;
export type FinancialCorrectionResult = Readonly<z.infer<typeof FinancialCorrectionResultSchema>>;
export type LedgerEntry = Readonly<z.infer<typeof LedgerEntrySchema>>;
