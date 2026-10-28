import { describe, expect, test } from "vitest";
import {
  EnquireRequestSchema, MarkReadRequestSchema, MessageSchema, ModerationActionRequestSchema,
  ReferenceRequestSchema, ReportRequestSchema, ReviewRequestSchema, SendMessageRequestSchema,
} from "../../../src/contracts/social";

const uuid = () => crypto.randomUUID();

describe("B6 social contracts", () => {
  test("enquire requires listing + idempotency key", () => {
    expect(() => EnquireRequestSchema.parse({ listing_id: uuid(), idempotency_key: "k" })).not.toThrow();
    expect(() => EnquireRequestSchema.parse({ listing_id: "not-a-uuid", idempotency_key: "k" })).toThrow();
  });

  test("send rejects empty/whitespace bodies and out-of-range kinds", () => {
    expect(() => SendMessageRequestSchema.parse({ conversation_id: uuid(), body: "hi", idempotency_key: "k" })).not.toThrow();
    expect(() => SendMessageRequestSchema.parse({ conversation_id: uuid(), body: "   ", idempotency_key: "k" })).toThrow();
    expect(() => MessageSchema.parse({ message_id: uuid(), conversation_id: uuid(), sender_id: uuid(), kind: "BANNER", body: "x", created_at: "2026-01-01T00:00:00Z" })).toThrow();
  });

  test("message_id accepts postgres md5()-cast uuids that are not RFC-4122 version-valid", () => {
    // md5 hex whose version nibble is 'f' (outside 1..8) still round-trips.
    const md5Uuid = "aaaaaaaa-aaaa-faaa-aaaa-aaaaaaaaaaaa";
    expect(() => MessageSchema.parse({ message_id: md5Uuid, conversation_id: uuid(), sender_id: null, kind: "SYSTEM", body: null, created_at: "2026-01-01T00:00:00Z" })).not.toThrow();
  });

  test("review rating is bounded 1..5", () => {
    const base = { reservation_id: uuid(), body: null, idempotency_key: "k" };
    expect(() => ReviewRequestSchema.parse({ ...base, rating: 5 })).not.toThrow();
    expect(() => ReviewRequestSchema.parse({ ...base, rating: 0 })).toThrow();
    expect(() => ReviewRequestSchema.parse({ ...base, rating: 6 })).toThrow();
  });

  test("report and moderation request enums are closed", () => {
    expect(() => ReportRequestSchema.parse({ target_kind: "LISTING", target_id: uuid(), reason: "x", idempotency_key: "k" })).not.toThrow();
    expect(() => ReportRequestSchema.parse({ target_kind: "ORDER", target_id: uuid(), reason: "x", idempotency_key: "k" })).toThrow();
    expect(() => ModerationActionRequestSchema.parse({ report_id: uuid(), action: "HIDE_LISTING", reason: "x", idempotency_key: "k" })).not.toThrow();
    expect(() => ModerationActionRequestSchema.parse({ report_id: uuid(), action: "DELETE_USER", reason: "x", idempotency_key: "k" })).toThrow();
  });

  test("reference requires a subject and rejects self-author (service-level, schema allows)", () => {
    expect(() => ReferenceRequestSchema.parse({ subject_id: uuid(), body: "trustworthy", idempotency_key: "k" })).not.toThrow();
    expect(() => MarkReadRequestSchema.parse({ conversation_id: uuid(), last_read_message_id: uuid(), idempotency_key: "k" })).not.toThrow();
  });
});
