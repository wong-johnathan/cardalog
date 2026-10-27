import { z } from "zod";
import {
  ConditionSchema, CostSchema, IdSchema, IdempotencyKeySchema, MoneySchema,
  QuantitySchema, UtcInstantSchema, VersionSchema,
} from "./common";

// Browser-safe OWNER-PRIVATE transports. Never reuse these for public/shared holdings.
// Caller identity, acquisition ordering and recipe scope are always server-derived.
export const RemainingQuantitySchema = z.number().int().min(0).max(1_000_000);
const CountSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const PreviewTokenSchema = z.string().min(1);
const ReasonSchema = z.string().refine((value) => value.trim().length > 0, "Reason required");
const stock = { variant_id: IdSchema, expected_stock_version: VersionSchema };
// Common CostSchema refinements use BigInt; stop malformed cents before invoking
// those refinements so safeParse remains a validation result, not a thrown error.
export const InventoryCostSchema = z.strictObject({
  unit_cost: MoneySchema.nullable(),
  cost_provenance: z.enum(["UNKNOWN", "RECORDED_ZERO", "RECORDED"]),
}).pipe(CostSchema);

export const AddLotRequestSchema = z.strictObject({
  ...stock, condition: ConditionSchema, quantity: QuantitySchema,
  cost: InventoryCostSchema.optional(), idempotency_key: IdempotencyKeySchema,
});
// Omitted cost means UNKNOWN at persistence, never RECORDED_ZERO.
export const KeepRequestSchema = z.strictObject({
  ...stock, keep: RemainingQuantitySchema.nullable(), idempotency_key: IdempotencyKeySchema,
});
export const CorrectCostRequestSchema = z.strictObject({
  lot_id: IdSchema, expected_stock_version: VersionSchema,
  expected_lot_version: VersionSchema, expected_cost_version: VersionSchema,
  cost: InventoryCostSchema, reason: ReasonSchema, preview_token: PreviewTokenSchema,
  idempotency_key: IdempotencyKeySchema,
});
// No caller-selected lots. Planner filters exact condition, then stable FIFO.
export const InventoryPreviewRequestSchema = z.discriminatedUnion("operation", [
  z.strictObject({ ...stock, operation: z.literal("TRIM") }),
  z.strictObject({ ...stock, operation: z.literal("REMOVE"), condition: ConditionSchema, quantity: QuantitySchema }),
  z.strictObject({
    ...stock, operation: z.literal("RECLASSIFY"), condition: ConditionSchema,
    to_condition: ConditionSchema, quantity: QuantitySchema,
  }).refine((value) => value.condition !== value.to_condition, "Condition must change"),
]);
// Signed token binds original operation, scope, allocations, versions and expiry.
// Recover matching receipts before new-command preview/CAS checks; never regenerate it.
export const InventoryCommitRequestSchema = z.strictObject({
  preview_token: PreviewTokenSchema, idempotency_key: IdempotencyKeySchema,
});
export const PrivateLotSchema = z.strictObject({
  id: IdSchema, variant_id: IdSchema, condition: ConditionSchema,
  quantity: RemainingQuantitySchema, cost: InventoryCostSchema,
  acquired_at: UtcInstantSchema, fifo_tie_id: IdSchema,
  version: VersionSchema, cost_version: VersionSchema,
});
export const InventoryAllocationSchema = z.strictObject({
  lot_id: IdSchema, condition: ConditionSchema, quantity: QuantitySchema,
  cost: InventoryCostSchema, expected_lot_version: VersionSchema, expected_cost_version: VersionSchema,
});
export const InventoryPreviewSchema = z.strictObject({
  operation: z.enum(["REMOVE", "TRIM", "RECLASSIFY"]), variant_id: IdSchema,
  stock_version: VersionSchema, owned: RemainingQuantitySchema,
  keep: RemainingQuantitySchema, offered: RemainingQuantitySchema,
  reserved: RemainingQuantitySchema, removable: RemainingQuantitySchema,
  retained: RemainingQuantitySchema, allocations: z.array(InventoryAllocationSchema),
  preview_token: PreviewTokenSchema, expires_at: UtcInstantSchema,
});

// Server read adapter derives mapping/freshness from persisted source truth.
// This is not a write API accepting a client assertion of quote eligibility.
const NonnegativeCentsSchema = z.string().regex(/^(?:0|[1-9][0-9]*)$/);
export const InventoryReferenceSchema = z.strictObject({
  value_cents: NonnegativeCentsSchema.nullable(), currency: z.string().min(1),
  source: z.string().min(1), quote_type: z.string().min(1), source_scope: z.string().min(1),
  as_of: UtcInstantSchema, freshness: z.enum(["CURRENT", "STALE"]),
  mapping: z.enum(["EXACT", "AMBIGUOUS", "UNMAPPED"]),
});
// Aggregate remaining lots by variant once. No offered/reserved addition, no cost input.
export const ValuationPositionSchema = z.strictObject({
  variant_id: IdSchema, quantity: RemainingQuantitySchema,
  reference: InventoryReferenceSchema.nullable(),
});
export const InventoryValuationSchema = z.strictObject({
  status: z.enum(["EMPTY", "COMPLETE", "PARTIAL", "UNAVAILABLE"]),
  current_value: MoneySchema.nullable(), stale_value: MoneySchema.nullable(),
  total_quantity: CountSchema, priced_quantity: CountSchema,
  stale_quantity: CountSchema, unvalued_quantity: CountSchema,
  references: z.array(z.strictObject({ variant_id: IdSchema, reference: InventoryReferenceSchema.nullable() })),
});

export type AddLotRequest = Readonly<z.infer<typeof AddLotRequestSchema>>;
export type KeepRequest = Readonly<z.infer<typeof KeepRequestSchema>>;
export type CorrectCostRequest = Readonly<z.infer<typeof CorrectCostRequestSchema>>;
export type InventoryPreviewRequest = Readonly<z.infer<typeof InventoryPreviewRequestSchema>>;
export type InventoryCommitRequest = Readonly<z.infer<typeof InventoryCommitRequestSchema>>;
export type PrivateLot = Readonly<z.infer<typeof PrivateLotSchema>>;
export type InventoryAllocation = Readonly<z.infer<typeof InventoryAllocationSchema>>;
export type InventoryPreview = Readonly<z.infer<typeof InventoryPreviewSchema>>;
export type InventoryReference = Readonly<z.infer<typeof InventoryReferenceSchema>>;
export type ValuationPosition = Readonly<z.infer<typeof ValuationPositionSchema>>;
export type InventoryValuation = Readonly<z.infer<typeof InventoryValuationSchema>>;
