import { describe, expect, it } from "vitest";
import * as deals from "../../src/contracts/deals";
import * as social from "../../src/contracts/social";

const id = "11111111-1111-4111-8111-111111111111";
const otherId = "22222222-2222-4222-8222-222222222222";
const at = "2026-08-31T12:34:56.123456Z";
const business = {
  state: "COMPACTED", role: "SELLER", outcome: "COMPLETED",
  terminal_effect_id: id, terminal_transaction_id: otherId, variant_id: otherId, condition: "NM", quantity: 2,
  agreed_unit_price_cents: "150", completed_at: at, ledger_entry_id: id,
};
const summary = {
  state: "DETACHED_DELETED_COUNTERPARTY", conversation_id: id, owner_id: otherId,
  owner_role: "BUYER", variant_id: id, unread_count: 1, last_message_at: at,
};
const ownerMessage = {
  message_id: id, conversation_id: id, author_kind: "OWNER", kind: "TEXT",
  body: "surviving owner's independent text", created_at: at,
};
const neutralMessage = {
  message_id: otherId, conversation_id: id, author_kind: "DELETED_COUNTERPARTY",
  kind: "NEUTRAL", body: null, created_at: at,
};

describe("B8 separate owner-private compacted terminal contract", () => {
  it("round-trips seller-owned financial reference without inventing reservation history", () => {
    expect(deals.CompactedTerminalSchema.parse(business)).toEqual(business);
    expect(deals.SellerReservationSchema.safeParse(business).success).toBe(false);
    expect(deals.SellerStatusSchema.parse(business)).toEqual(business);
    expect(deals.BuyerStatusSchema.safeParse(business).success).toBe(false);
  });
  it("round-trips buyer agreed acquisition without seller basis", () => {
    const { ledger_entry_id: ignored, ...terms } = business;
    void ignored;
    const buyer = {
      ...terms, role: "BUYER",
      acquisition: { acquisition_id: id, variant_id: otherId, condition: "NM", quantity: 2, unit_cost_cents: "150", completed_at: at },
    };
    expect(deals.CompactedTerminalSchema.parse(buyer)).toEqual(buyer);
    expect(deals.BuyerStatusSchema.parse(buyer)).toEqual(buyer);
    expect(deals.SellerStatusSchema.safeParse(buyer).success).toBe(false);
  });
  it.each(["listing_id", "seller_id", "buyer_id", "due_at", "version", "revision_id", "current_revision", "cost_cents", "sold_at"])("rejects removed historical/private key %s", (key) => {
    expect(deals.CompactedTerminalSchema.safeParse({ ...business, [key]: id }).success).toBe(false);
  });
  it("requires an independent completed ledger, but forbids one for cancellation", () => {
    expect(deals.CompactedTerminalSchema.safeParse({ ...business, ledger_entry_id: null }).success).toBe(false);
    expect(deals.CompactedTerminalSchema.safeParse({ ...business, outcome: "CANCELLED" }).success).toBe(false);
    expect(deals.CompactedTerminalSchema.parse({ ...business, outcome: "CANCELLED", ledger_entry_id: null }).outcome).toBe("CANCELLED");
  });
  it("requires a completed buyer acquisition with exactly the agreed facts", () => {
    const { ledger_entry_id: ignored, ...terms } = business;
    void ignored;
    const acquisition = { acquisition_id: id, variant_id: otherId, condition: "NM", quantity: 2, unit_cost_cents: "150", completed_at: at };
    const buyer = { ...terms, role: "BUYER", acquisition };
    expect(deals.CompactedTerminalSchema.safeParse({ ...buyer, acquisition: null }).success).toBe(false);
    for (const patch of [{ quantity: 3 }, { unit_cost_cents: "151" }, { variant_id: id }, { condition: "LP" }, { completed_at: "2026-08-31T12:34:56.123457Z" }]) {
      expect(deals.CompactedTerminalSchema.safeParse({ ...buyer, acquisition: { ...acquisition, ...patch } }).success).toBe(false);
    }
    expect(deals.CompactedTerminalSchema.safeParse({ ...buyer, outcome: "CANCELLED" }).success).toBe(false);
    expect(deals.CompactedTerminalSchema.safeParse({ ...buyer, outcome: "CANCELLED", acquisition: null }).success).toBe(true);
  });
  it.each(["PROCESSING", "PENDING"])("does not represent %s as terminal", (outcome) => {
    expect(deals.CompactedTerminalSchema.safeParse({ ...business, outcome }).success).toBe(false);
  });
});

describe("B8 detached read-only conversation contract", () => {
  it("retains only owner identity and safe variant context", () => {
    expect(social.DetachedThreadSummarySchema.parse(summary)).toEqual(summary);
    const { last_message_at: ignored, ...fields } = summary;
    void ignored;
    const thread = { ...fields, messages: [ownerMessage, neutralMessage] };
    expect(social.DetachedThreadSchema.parse(thread)).toEqual(thread);
    expect(social.ThreadSchema.safeParse(thread).success).toBe(false);
  });
  it.each(["listing_id", "seller_id", "buyer_id", "counterparty_id", "subject_id"])("rejects deleted linkage %s", (key) => {
    expect(social.DetachedThreadSummarySchema.safeParse({ ...summary, [key]: id }).success).toBe(false);
  });
  it("accepts non-RFC system IDs already produced by PostgreSQL", () => {
    expect(social.DetachedMessageSchema.safeParse({ ...neutralMessage, message_id: "00000000-0000-0000-0000-000000000000" }).success).toBe(true);
  });
  it("can preserve the owner's own enquiry event without calling it a deleted-party event", () => {
    expect(social.DetachedMessageSchema.safeParse({ ...ownerMessage, kind: "SYSTEM", body: null }).success).toBe(true);
    expect(social.DetachedMessageSchema.safeParse({ ...ownerMessage, kind: "SYSTEM", body: "untyped system body" }).success).toBe(false);
  });
  it("does not permit deleted-party text, sender linkage or owner-neutral ambiguity", () => {
    expect(social.DetachedMessageSchema.parse(neutralMessage)).toEqual(neutralMessage);
    expect(social.DetachedMessageSchema.parse(ownerMessage)).toEqual(ownerMessage);
    for (const message of [
      { ...neutralMessage, body: "deleted text" }, { ...neutralMessage, sender_id: id },
      { ...neutralMessage, kind: "TEXT" }, { ...ownerMessage, body: null },
      { ...ownerMessage, kind: "NEUTRAL" }, { ...ownerMessage, sender_id: otherId },
    ]) expect(social.DetachedMessageSchema.safeParse(message).success).toBe(false);
  });
  it("rejects a displayed message from another detached conversation", () => {
    const { last_message_at: ignored, ...thread } = summary;
    void ignored;
    expect(social.DetachedThreadSchema.safeParse({ ...thread, messages: [{ ...neutralMessage, conversation_id: otherId }] }).success).toBe(false);
  });
});
