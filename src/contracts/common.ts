import { z } from "zod";

// Browser-safe transport only. Domain services own authorization and persistence.
export const GameSchema = z.enum(["MTG", "POKEMON", "GA", "RIFTBOUND", "LORCANA"]);
export const ConditionSchema = z.enum(["NM", "LP", "MP", "HP", "DAMAGED"]);
export const IdSchema = z.uuid();
export const UtcInstantSchema = z.iso.datetime({ offset: false });
export const QuantitySchema = z.number().int().min(1).max(1_000_000);
export const VersionSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const cents = z.string().regex(/^(?:0|-?[1-9][0-9]*)$/);
export const MoneySchema = z.strictObject({ amount_cents: cents, currency: z.literal("USD") });
export const UnitMoneySchema = MoneySchema.refine(
  ({ amount_cents }) => BigInt(amount_cents) >= 0n && BigInt(amount_cents) <= 1_000_000_000n,
  "Unit cents must be between 0 and 1000000000",
);
export const CostSchema = z.discriminatedUnion("cost_provenance", [
  z.strictObject({ unit_cost: z.null(), cost_provenance: z.literal("UNKNOWN") }),
  z.strictObject({ unit_cost: UnitMoneySchema.refine((v) => v.amount_cents === "0"), cost_provenance: z.literal("RECORDED_ZERO") }),
  z.strictObject({ unit_cost: UnitMoneySchema.refine((v) => BigInt(v.amount_cents) > 0n), cost_provenance: z.literal("RECORDED") }),
]);
export const IdempotencyKeySchema = z.string().min(1).refine(
  (key) => new TextEncoder().encode(key).byteLength <= 128,
  "Idempotency key exceeds 128 UTF8 bytes",
);
export const SourceIdentitySchema = z.strictObject({
  game: GameSchema, source: z.string().min(1), source_id: z.string().min(1),
});
// Common fields only. Each domain extends the shape with its supported facets/sorts.
export const ViewQuerySchema = z.strictObject({
  game: z.enum(["ALL", ...GameSchema.options]).optional(),
  q: z.string().max(500).optional(),
  sort: z.string().min(1).max(80).optional(),
  page: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).default(1),
});
export const ErrorCodeSchema = z.enum([
  "VALIDATION", "UNAUTHENTICATED", "FORBIDDEN", "NOT_FOUND", "CONFLICT",
  "IDEMPOTENCY_CONFLICT", "PREVIEW_STALE", "DEAL_CHANGED", "RESERVED_COST_REVIEW_REQUIRED",
  "UNAVAILABLE", "UNKNOWN_COMMIT",
]);
export const ErrorEnvelopeSchema = z.strictObject({
  ok: z.literal(false),
  error: z.strictObject({ code: ErrorCodeSchema, request_id: IdSchema }),
});
export const ReceiptReferenceSchema = z.strictObject({ receipt_id: IdSchema });
export const privateHeaders = Object.freeze({ "Cache-Control": "private, no-store" });

export type Game = z.infer<typeof GameSchema>;
export type Condition = z.infer<typeof ConditionSchema>;
export type Money = Readonly<z.infer<typeof MoneySchema>>;
export type Cost = Readonly<z.infer<typeof CostSchema>>;
export type ViewQuery = Readonly<z.infer<typeof ViewQuerySchema>>;
export type ErrorEnvelope = Readonly<z.infer<typeof ErrorEnvelopeSchema>>;
export type ReceiptReference = Readonly<z.infer<typeof ReceiptReferenceSchema>>;
export type SuccessEnvelope<T> = Readonly<{ ok: true; data: T }>;
// B1 supplies persisted receipt recovery; accepted effect and current projection stay separate.
export type MutationResult<Accepted, Current> = Readonly<{
  receipt_id: string; accepted: Accepted; current: Current;
}>;

// Only call after strict domain validation. No undefined, floats, dates, bigint or cycles.
// Sorting object keys preserves array order, null/zero and original string bytes.
export function canonicalPayload(input: unknown): string {
  const active = new Set<object>();
  function encode(value: unknown): string {
    if (value === null || typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
    if (typeof value === "number" && Number.isSafeInteger(value) && !Object.is(value, -0)) return JSON.stringify(value);
    if (typeof value !== "object" || value === null || active.has(value)) throw new TypeError("Not canonical JSON");
    active.add(value);
    try {
      if (Array.isArray(value)) {
        return `[${Array.from(value, (item) => encode(item)).join(",")}]`;
      }
      if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) throw new TypeError("Not a JSON object");
      if (Object.getOwnPropertySymbols(value).length) throw new TypeError("Symbol keys are not JSON");
      const record = value as Record<string, unknown>;
      return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${encode(record[key])}`).join(",")}}`;
    } finally { active.delete(value); }
  }
  return encode(input);
}
