import { z } from "zod";
import { IdSchema, IdempotencyKeySchema, UtcInstantSchema } from "./common";

// Social domain transports. Message bodies and report contents are
// CONFIDENTIAL: these DTOs must never be logged, embedded in error payloads or
// metadata, exported, or passed to any AI projection. Trust/reviews and
// references are participant-scoped; unread counts must not leak the existence
// of other users' threads. Caller identity and recipe scope are server-derived.

export const MessageKindSchema = z.enum(["TEXT", "SYSTEM"]);
export const ReportTargetKindSchema = z.enum(["LISTING", "USER", "MESSAGE"]);
export const ModerationActionKindSchema = z.enum(["HIDE_LISTING", "DISABLE_USER"]);

const TextBodySchema = z.string().min(1).max(4000).refine((v) => v.trim().length > 0, "body required");
// Postgres accepts md5()::uuid system-message ids that are not RFC-4122
// version-valid; the DTO must round-trip them without inventing a version.
const RawUuidSchema = z.string().regex(/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/);

// --- Messages ----------------------------------------------------------------

export const EnquireRequestSchema = z.strictObject({
  listing_id: IdSchema, idempotency_key: IdempotencyKeySchema,
});
export const SendMessageRequestSchema = z.strictObject({
  conversation_id: IdSchema, body: TextBodySchema, idempotency_key: IdempotencyKeySchema,
});
export const MarkReadRequestSchema = z.strictObject({
  conversation_id: IdSchema, last_read_message_id: RawUuidSchema, idempotency_key: IdempotencyKeySchema,
});

export const MessageSchema = z.strictObject({
  message_id: RawUuidSchema, conversation_id: IdSchema, sender_id: IdSchema.nullable(),
  kind: MessageKindSchema, body: z.string().nullable(), created_at: UtcInstantSchema,
});
export const ThreadSummarySchema = z.strictObject({
  conversation_id: IdSchema, listing_id: IdSchema, buyer_id: IdSchema, seller_id: IdSchema,
  unread_count: z.number().int().min(0), last_message_at: UtcInstantSchema.nullable(),
});
export const ThreadSchema = z.strictObject({
  conversation_id: IdSchema, listing_id: IdSchema, buyer_id: IdSchema, seller_id: IdSchema,
  unread_count: z.number().int().min(0), messages: z.array(MessageSchema),
});

// A detached owner projection is NOT an active Conversation with nullable
// parties. It contains no deleted identity/listing join and cannot be sent to.
export const DetachedMessageSchema = z.discriminatedUnion("author_kind", [
  z.strictObject({
    message_id: RawUuidSchema, conversation_id: IdSchema,
    author_kind: z.literal("OWNER"), kind: MessageKindSchema,
    body: TextBodySchema.nullable(), created_at: UtcInstantSchema,
  }).refine((row) => row.kind === "SYSTEM" ? row.body === null : row.body !== null,
    "Owner text requires a body; system events have no body"),
  z.strictObject({
    message_id: RawUuidSchema, conversation_id: IdSchema,
    author_kind: z.literal("DELETED_COUNTERPARTY"), kind: z.literal("NEUTRAL"),
    body: z.null(), created_at: UtcInstantSchema,
  }),
]);
const DetachedThreadFields = {
  state: z.literal("DETACHED_DELETED_COUNTERPARTY"), conversation_id: IdSchema,
  owner_id: IdSchema, owner_role: z.enum(["BUYER", "SELLER"]), variant_id: IdSchema,
  unread_count: z.number().int().min(0),
};
export const DetachedThreadSummarySchema = z.strictObject({
  ...DetachedThreadFields, last_message_at: UtcInstantSchema.nullable(),
});
export const DetachedThreadSchema = z.strictObject({
  ...DetachedThreadFields, messages: z.array(DetachedMessageSchema),
}).refine((row) => row.messages.every((message) => message.conversation_id === row.conversation_id),
  "Displayed messages must belong to this detached conversation");
export type DetachedMessage = Readonly<z.infer<typeof DetachedMessageSchema>>;
export type DetachedThreadSummary = Readonly<z.infer<typeof DetachedThreadSummarySchema>>;
export type DetachedThread = Readonly<z.infer<typeof DetachedThreadSchema>>;

// --- Trust: reviews / references ---------------------------------------------

export const ReviewRequestSchema = z.strictObject({
  reservation_id: IdSchema, rating: z.number().int().min(1).max(5),
  body: z.string().max(4000).nullable(), idempotency_key: IdempotencyKeySchema,
});
export const ReviewSchema = z.strictObject({
  review_id: IdSchema, reservation_id: IdSchema, reviewer_id: IdSchema,
  rating: z.number().int().min(1).max(5), body: z.string().nullable(),
});
export const ReferenceRequestSchema = z.strictObject({
  subject_id: IdSchema, body: z.string().max(4000).nullable(), idempotency_key: IdempotencyKeySchema,
});
export const ReferenceSchema = z.strictObject({
  reference_id: IdSchema, author_id: IdSchema, subject_id: IdSchema, body: z.string().nullable(),
});

// --- Reports / moderation -----------------------------------------------------

export const ReportRequestSchema = z.strictObject({
  target_kind: ReportTargetKindSchema, target_id: IdSchema,
  reason: TextBodySchema, idempotency_key: IdempotencyKeySchema,
});
export const ReportSchema = z.strictObject({
  report_id: IdSchema, reporter_id: IdSchema.nullable(), target_kind: ReportTargetKindSchema,
  target_id: IdSchema, reason: z.string(), status: z.enum(["OPEN", "RESOLVED"]),
});
export const ModerationActionRequestSchema = z.strictObject({
  report_id: IdSchema, action: ModerationActionKindSchema,
  reason: TextBodySchema, idempotency_key: IdempotencyKeySchema,
});
export const ModerationActionSchema = z.strictObject({
  action_id: IdSchema, report_id: IdSchema, operator_id: IdSchema.nullable(),
  action: ModerationActionKindSchema, effect: z.string(), reason: z.string(),
  created_at: UtcInstantSchema,
});
export const ReportTargetSchema = z.discriminatedUnion("target_kind", [
  z.strictObject({
    target_kind: z.literal("MESSAGE"), message_id: RawUuidSchema, conversation_id: IdSchema,
    listing_id: IdSchema, kind: MessageKindSchema, body: z.string().nullable(), created_at: UtcInstantSchema,
  }),
  z.strictObject({
    target_kind: z.literal("LISTING"), listing_id: IdSchema, seller_id: IdSchema, variant_id: IdSchema,
    condition: z.string(), quantity: z.number().int().min(0), unit_price_cents: z.string(), status: z.enum(["ACTIVE", "CLOSED"]),
    photos: z.array(z.strictObject({ photo_id: IdSchema, image_url: z.string(), position: z.number().int().min(0).max(14), label: z.string() })),
  }),
  z.strictObject({
    target_kind: z.literal("USER"), seller_id: IdSchema, display_name: z.string().min(1).max(256), verified: z.boolean(),
    completed_review_count: z.number().int().min(0), completed_rating_sum: z.number().int().min(0), reference_count: z.number().int().min(0),
  }),
]);
export const ReportDetailSchema = z.strictObject({
  report: ReportSchema,
  target: ReportTargetSchema,
  actions: z.array(ModerationActionSchema),
});

export type EnquireRequest = Readonly<z.infer<typeof EnquireRequestSchema>>;
export type SendMessageRequest = Readonly<z.infer<typeof SendMessageRequestSchema>>;
export type MarkReadRequest = Readonly<z.infer<typeof MarkReadRequestSchema>>;
export type Message = Readonly<z.infer<typeof MessageSchema>>;
export type ThreadSummary = Readonly<z.infer<typeof ThreadSummarySchema>>;
export type Thread = Readonly<z.infer<typeof ThreadSchema>>;
export type ReviewRequest = Readonly<z.infer<typeof ReviewRequestSchema>>;
export type Review = Readonly<z.infer<typeof ReviewSchema>>;
export type ReferenceRequest = Readonly<z.infer<typeof ReferenceRequestSchema>>;
export type Reference = Readonly<z.infer<typeof ReferenceSchema>>;
export type ReportRequest = Readonly<z.infer<typeof ReportRequestSchema>>;
export type Report = Readonly<z.infer<typeof ReportSchema>>;
export type ModerationActionRequest = Readonly<z.infer<typeof ModerationActionRequestSchema>>;
export type ModerationAction = Readonly<z.infer<typeof ModerationActionSchema>>;
export type ReportTarget = Readonly<z.infer<typeof ReportTargetSchema>>;
export type ReportDetail = Readonly<z.infer<typeof ReportDetailSchema>>;
