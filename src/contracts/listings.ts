import { z } from "zod";
import {
  ConditionSchema, GameSchema, IdSchema, IdempotencyKeySchema, MoneySchema,
  QuantitySchema, UtcInstantSchema, VersionSchema,
} from "./common";

// B5 listings / bulk / photos transports. Asking prices are USD-only integer
// cents; the wire schema never accepts a currency field (any foreign currency
// payload is rejected as an unknown field, satisfying AC-023 without a picker).
// No owner cost/lot/history/finance data is ever present in these DTOs.

const CENTS_PATTERN = /^(0|[1-9][0-9]*)$/;
export const AskingPriceCentsSchema = z.string().refine((value) => {
  if (!CENTS_PATTERN.test(value)) return false;
  try { return BigInt(value) <= 1_000_000_000n; } catch { return false; }
}, "Asking price must be an integer between 0 and 1000000000 cents");

const LocationSchema = z.string().max(200).nullable();
const NoteSchema = z.string().max(2000).nullable();
const PreviewTokenSchema = z.string().min(1);

// --- Single listing -----------------------------------------------------------

export const ListingCreateRequestSchema = z.strictObject({
  variant_id: IdSchema,
  condition: ConditionSchema,
  quantity: QuantitySchema,
  unit_price_cents: AskingPriceCentsSchema,
  location: LocationSchema.optional(),
  note: NoteSchema.optional(),
  expected_stock_version: VersionSchema,
  idempotency_key: IdempotencyKeySchema,
});

export const ListingEditRequestSchema = z.strictObject({
  listing_id: IdSchema,
  quantity: QuantitySchema,
  unit_price_cents: AskingPriceCentsSchema,
  location: LocationSchema.optional(),
  note: NoteSchema.optional(),
  expected_version: VersionSchema,
  idempotency_key: IdempotencyKeySchema,
});

export const ListingCloseRequestSchema = z.strictObject({
  listing_id: IdSchema,
  expected_version: VersionSchema,
  idempotency_key: IdempotencyKeySchema,
});

const OpaquePhotoFields = {
  photo_id: IdSchema,
  image_url: z.string().regex(/^\/api\/photos\/[0-9a-f-]{36}$/),
  position: z.number().int().min(0).max(14),
  label: z.string().max(200),
};
export const ListingPhotoSchema = z.strictObject(OpaquePhotoFields);

// Public photo projection: the storage key/bucket path is NEVER present. The
// public surface references a photo only by its opaque photo id plus the
// server-owned display position/label (a stranger can derive no storage key).
export const PublicPhotoSchema = ListingPhotoSchema;

export const MarketplaceQuerySchema = z.strictObject({
  game: z.enum(["ALL", ...GameSchema.options]).default("ALL"),
  q: z.string().trim().max(500).default(""),
  sort: z.enum(["price", "price_desc", "name", "name_desc"]).default("price"),
  page: z.coerce.number().int().min(1).max(100000).default(1),
  page_size: z.coerce.number().int().min(1).max(100).default(24),
});
export const MarketplaceSellerSchema = z.strictObject({
  seller_id: IdSchema,
  display_name: z.string().min(1).max(256),
  verified: z.boolean(),
  completed_review_count: z.number().int().min(0),
  completed_rating_sum: z.number().int().min(0),
  reference_count: z.number().int().min(0),
});
export const MarketplaceListingSchema = z.strictObject({
  listing_id: IdSchema, variant_id: IdSchema, card_id: IdSchema, printing_id: IdSchema,
  game: GameSchema, name: z.string().min(1).max(300), set_code: z.string().min(1).max(100),
  collector_number: z.string().min(1).max(100), language: z.string().min(1).max(30), finish: z.string().min(1).max(80),
  condition: ConditionSchema, quantity: z.number().int().min(1), unit_price: MoneySchema,
  location: LocationSchema, note: NoteSchema, photos: z.array(PublicPhotoSchema),
  seller: MarketplaceSellerSchema,
  reference: z.strictObject({
    amount_cents: AskingPriceCentsSchema, currency: z.literal("USD"), as_of: UtcInstantSchema,
    source: z.literal("TCGCSV"), quote_type: z.literal("MARKET"), source_scope: z.literal("FINISH"),
    freshness: z.enum(["CURRENT", "STALE"]),
  }).nullable(),
});
export const MarketplacePageSchema = z.strictObject({
  rows: z.array(MarketplaceListingSchema), page: z.number().int().min(1), page_size: z.number().int().min(1).max(100),
  total: z.number().int().min(0),
});

// Public + owner listing projection. No seller cost/lot/history/finance fields.
// Public photos carry an opaque listing-scoped reference only (no object_key).
export const PublicListingSchema = z.strictObject({
  listing_id: IdSchema,
  seller_id: IdSchema,
  variant_id: IdSchema,
  condition: ConditionSchema,
  quantity: z.number().int().min(0),
  unit_price: MoneySchema,
  location: z.string().nullable(),
  note: z.string().nullable(),
  status: z.enum(["ACTIVE", "CLOSED"]),
  version: VersionSchema,
  photos: z.array(PublicPhotoSchema),
});

// Owner read model adds the exact commitment counts used to guard availability,
// and keeps the storage key the owner needs to manage their own uploads.
export const SellerListingSchema = PublicListingSchema.extend({
  owned: z.number().int().min(0),
  reserved: z.number().int().min(0),
  offered: z.number().int().min(0),
  available: z.number().int().min(0),
}).extend({ photos: z.array(ListingPhotoSchema) });

// --- Bulk (flat vs reference-adjusted pricing, per-row outcomes) --------------

export const BulkPricingModeSchema = z.enum(["FLAT", "REFERENCE"]);

export const BulkRowRequestSchema = z.discriminatedUnion("pricing_mode", [
  z.strictObject({
    pricing_mode: z.literal("FLAT"),
    variant_id: IdSchema,
    condition: ConditionSchema,
    quantity: QuantitySchema,
    unit_price_cents: AskingPriceCentsSchema,
  }),
  z.strictObject({
    pricing_mode: z.literal("REFERENCE"),
    variant_id: IdSchema,
    condition: ConditionSchema,
    quantity: QuantitySchema,
    adjustment_bps: z.number().int(),
    floor_cents: AskingPriceCentsSchema,
    accept_stale: z.boolean().optional(),
  }),
]);

export const BulkPreviewRequestSchema = z.strictObject({
  rows: z.array(BulkRowRequestSchema).min(1).max(200),
  expected_stock_versions: z.record(IdSchema, VersionSchema),
});

export const BulkPreviewRowSchema = z.strictObject({
  row_index: z.number().int().min(0),
  variant_id: IdSchema,
  condition: ConditionSchema,
  quantity: QuantitySchema,
  pricing_mode: BulkPricingModeSchema,
  unit_price_cents: z.string(),
  status: z.enum(["READY", "DUPLICATE", "UNPRICED", "UNAVAILABLE", "NON_USD"]),
  reason: z.string().nullable(),
});

export const BulkPreviewSchema = z.strictObject({
  rows: z.array(BulkPreviewRowSchema),
  preview_token: PreviewTokenSchema,
  expires_at: UtcInstantSchema,
});

export const BulkCommitRequestSchema = z.strictObject({
  preview_token: PreviewTokenSchema,
  idempotency_key: IdempotencyKeySchema,
});

export const BulkRowResultSchema = z.strictObject({
  row_index: z.number().int().min(0),
  variant_id: IdSchema,
  condition: ConditionSchema,
  outcome: z.enum(["CREATED", "SKIPPED", "FAILED", "UNKNOWN"]),
  listing_id: IdSchema.nullable(),
  receipt_id: IdSchema.nullable(),
  error_code: z.string().nullable(),
});

export const BulkCommitResultSchema = z.strictObject({
  rows: z.array(BulkRowResultSchema),
});

export const BulkStatusRequestSchema = z.strictObject({
  preview_token: PreviewTokenSchema,
  idempotency_key: IdempotencyKeySchema,
});

export const BulkStatusResultSchema = z.strictObject({
  rows: z.array(BulkRowResultSchema),
});

// Photos (presign / finalize, S3-compatible). Photo display order is
// SERVER-OWNED: the client never supplies a position. The presign request only
// declares the upload intent (listing, content type, byte size, label); the
// server assigns the next free position and persists it.
export const PhotoPresignRequestSchema = z.strictObject({
  listing_id: IdSchema,
  content_type: z.enum(["image/jpeg", "image/png", "image/webp"]),
  size_bytes: z.number().int().min(1).max(5 * 1024 * 1024),
  label: z.string().max(200).optional(),
  idempotency_key: IdempotencyKeySchema,
});

export const PhotoPresignSchema = z.strictObject({
  photo_id: IdSchema,
  listing_id: IdSchema,
  upload_url: z.string().url(),
  upload_method: z.literal("PUT"),
  content_type: z.enum(["image/jpeg", "image/png", "image/webp"]),
  position: z.number().int().min(0).max(14),
  label: z.string().max(200),
  finalize_token: PreviewTokenSchema,
  expires_at: UtcInstantSchema,
});

export const PhotoFinalizeRequestSchema = z.strictObject({
  listing_id: IdSchema,
  finalize_token: PreviewTokenSchema,
  idempotency_key: IdempotencyKeySchema,
});

export const PhotoFinalizeResultSchema = z.strictObject({
  listing_id: IdSchema,
  photos: z.array(ListingPhotoSchema),
});

export const PhotoReloadRequestSchema = z.strictObject({
  listing_id: IdSchema,
});

export const PhotoReloadResultSchema = z.strictObject({
  listing_id: IdSchema,
  photos: z.array(ListingPhotoSchema),
});

export const PhotoSaveRequestSchema = z.strictObject({
  expected_version: VersionSchema,
  photos: z.array(z.strictObject({ photo_id: IdSchema, label: z.string().max(200) })).max(15)
    .refine((photos) => new Set(photos.map((photo) => photo.photo_id)).size === photos.length, "duplicate photo id"),
  idempotency_key: IdempotencyKeySchema,
});
export const PhotoSaveResultSchema = z.strictObject({
  listing_id: IdSchema,
  version: VersionSchema,
  photos: z.array(ListingPhotoSchema),
});

export const PhotoRecoveryCommandSchema = z.enum([
  "ListingPhotoPresign.v1",
  "ListingPhotoFinalize.v1",
  "ListingPhotosSave.v1",
  "ListingPhotoAbandon.v1",
]);
export const PhotoReconcileRequestSchema = z.strictObject({
  listing_id: IdSchema,
  photo_ids: z.array(IdSchema).max(15)
    .refine((ids) => new Set(ids).size === ids.length, "duplicate photo id")
    .refine((ids) => ids.every((id, index) => index === 0 || ids[index - 1]! < id), "photo ids must be sorted"),
  mutation: z.strictObject({ command: PhotoRecoveryCommandSchema, idempotency_key: IdempotencyKeySchema }).nullable(),
  probe_photo_id: IdSchema.nullable(),
}).superRefine((value, context) => {
  if (value.probe_photo_id !== null && !value.photo_ids.includes(value.probe_photo_id)) {
    context.addIssue({ code: "custom", message: "probe photo must be selected", path: ["probe_photo_id"] });
  }
});
export const PhotoAbandonRequestSchema = z.strictObject({
  listing_id: IdSchema,
  photo_id: IdSchema,
  expected_version: VersionSchema,
  confirmation: z.literal("ABANDON_UNFINISHED_UPLOAD"),
  idempotency_key: IdempotencyKeySchema,
});
export const PhotoUploadReconciliationSchema = z.strictObject({
  listing_id: IdSchema,
  version: VersionSchema,
  status: z.enum(["ACTIVE", "CLOSED"]),
  photos: z.array(ListingPhotoSchema),
  pending: z.array(z.strictObject({
    photo_id: IdSchema,
    position: z.number().int().min(0).max(14),
    label: z.string().max(200),
    expires_at: UtcInstantSchema.nullable(),
    state: z.enum(["ACTIVE", "EXPIRED", "REVOKED", "INVALID"]),
    bytes: z.enum(["UNOBSERVED", "PRESENT_UNVERIFIED", "MISSING", "UNKNOWN"]),
  })).max(15),
  selected: z.array(z.strictObject({ photo_id: IdSchema, state: z.enum(["PENDING", "FINALIZED", "ABANDONED", "ABSENT"]) })).max(15),
  capacity: z.strictObject({ limit: z.literal(15), occupied: z.number().int().min(0).max(15), available: z.number().int().min(0).max(15) }),
  mutation: z.strictObject({
    state: z.enum(["COMMITTED", "NOT_COMMITTED_OBSERVED"]),
    accepted: z.strictObject({
      command: PhotoRecoveryCommandSchema,
      resource_kind: z.string().min(1),
      resource_id: IdSchema,
      result_version: VersionSchema,
      outcome: z.string().min(1),
    }).nullable(),
    photo_id: IdSchema.nullable(),
  }).nullable(),
});
export const PhotoAbandonResultSchema = z.strictObject({
  accepted: z.strictObject({
    command: z.literal("ListingPhotoAbandon.v1"),
    resource_kind: z.literal("Listing"),
    resource_id: IdSchema,
    result_version: VersionSchema,
    outcome: z.literal("ACCEPTED"),
  }),
  abandoned_photo_id: IdSchema,
  current: PhotoUploadReconciliationSchema,
});

export type ListingCreateRequest = Readonly<z.infer<typeof ListingCreateRequestSchema>>;
export type ListingEditRequest = Readonly<z.infer<typeof ListingEditRequestSchema>>;
export type ListingCloseRequest = Readonly<z.infer<typeof ListingCloseRequestSchema>>;
export type ListingPhoto = Readonly<z.infer<typeof ListingPhotoSchema>>;
export type PublicPhoto = Readonly<z.infer<typeof PublicPhotoSchema>>;
export type PublicListing = Readonly<z.infer<typeof PublicListingSchema>>;
export type SellerListing = Readonly<z.infer<typeof SellerListingSchema>>;
export type BulkRowRequest = Readonly<z.infer<typeof BulkRowRequestSchema>>;
export type BulkPreviewRequest = Readonly<z.infer<typeof BulkPreviewRequestSchema>>;
export type BulkPreview = Readonly<z.infer<typeof BulkPreviewSchema>>;
export type BulkCommitRequest = Readonly<z.infer<typeof BulkCommitRequestSchema>>;
export type BulkCommitResult = Readonly<z.infer<typeof BulkCommitResultSchema>>;
export type BulkStatusRequest = Readonly<z.infer<typeof BulkStatusRequestSchema>>;
export type BulkStatusResult = Readonly<z.infer<typeof BulkStatusResultSchema>>;
export type PhotoPresignRequest = Readonly<z.infer<typeof PhotoPresignRequestSchema>>;
export type PhotoPresign = Readonly<z.infer<typeof PhotoPresignSchema>>;
export type PhotoFinalizeRequest = Readonly<z.infer<typeof PhotoFinalizeRequestSchema>>;
export type PhotoFinalizeResult = Readonly<z.infer<typeof PhotoFinalizeResultSchema>>;
export type MarketplaceQuery = Readonly<z.infer<typeof MarketplaceQuerySchema>>;
export type MarketplaceListing = Readonly<z.infer<typeof MarketplaceListingSchema>>;
export type MarketplacePage = Readonly<z.infer<typeof MarketplacePageSchema>>;
export type PhotoSaveRequest = Readonly<z.infer<typeof PhotoSaveRequestSchema>>;
export type PhotoSaveResult = Readonly<z.infer<typeof PhotoSaveResultSchema>>;
export type PhotoReconcileRequest = Readonly<z.infer<typeof PhotoReconcileRequestSchema>>;
export type PhotoUploadReconciliation = Readonly<z.infer<typeof PhotoUploadReconciliationSchema>>;
export type PhotoAbandonRequest = Readonly<z.infer<typeof PhotoAbandonRequestSchema>>;
export type PhotoAbandonResult = Readonly<z.infer<typeof PhotoAbandonResultSchema>>;
