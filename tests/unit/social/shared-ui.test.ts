import { afterEach, describe, expect, test, vi } from "vitest";
import { PreferencesSchema } from "../../../src/contracts/auth";
import { ThreadListSchema, ThreadViewSchema, belongsToActor, latestReadableMessage } from "../../../src/components/social/models";
import { mutationAttempt, readCsrfCookie, readSocial, writeSocial } from "../../../src/components/social/transport";

const buyer = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const seller = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const stranger = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const conversation = "11111111-1111-4111-8111-111111111111";
const listing = "22222222-2222-4222-8222-222222222222";
const system = "f9c214df-fb86-8012-2414-b7c203ff0b4c";
const own = "33333333-3333-4333-8333-333333333333";
const counter = "44444444-4444-4444-8444-444444444444";
const date = "2026-12-02T00:00:00Z";

afterEach(() => vi.unstubAllGlobals());

describe("shared workspace projections", () => {
  test("buyer cannot acknowledge own/system events, seller can acknowledge enquiry", () => {
    const thread = ThreadViewSchema.parse({ conversation_id: conversation, listing_id: listing,
      buyer_id: buyer, seller_id: seller, unread_count: 1, messages: [
        { conversation_id: conversation, sender_id: null, kind: "SYSTEM", body: null, created_at: date, message_id: system },
        { conversation_id: conversation, sender_id: buyer, kind: "TEXT", body: "Fixture text", created_at: date, message_id: own },
      ] });
    expect(latestReadableMessage(thread, buyer)).toBeUndefined();
    expect(latestReadableMessage(thread, seller)).toBe(own);
    expect(latestReadableMessage(thread, stranger)).toBeUndefined();
    expect(latestReadableMessage({ ...thread, messages: thread.messages.slice(0, 1) } as typeof thread, seller)).toBe(system);
  });

  test("detached conversation only belongs to owner; deleted text cannot be rendered", () => {
    const detached = { state: "DETACHED_DELETED_COUNTERPARTY", conversation_id: conversation,
      owner_id: buyer, owner_role: "BUYER", variant_id: listing, unread_count: 1, messages: [
        { author_kind: "DELETED_COUNTERPARTY", kind: "NEUTRAL", body: null, message_id: counter, conversation_id: conversation, created_at: date },
        { author_kind: "OWNER", kind: "TEXT", body: "Own fixture", message_id: own, conversation_id: conversation, created_at: date },
      ] };
    const parsed = ThreadViewSchema.parse(detached);
    expect(belongsToActor(parsed, buyer)).toBe(true);
    expect(belongsToActor(parsed, seller)).toBe(false);
    expect(latestReadableMessage(parsed, buyer)).toBe(counter);
    expect(ThreadViewSchema.safeParse({ ...detached, messages: [{ ...detached.messages[0], body: "Deleted text leak" }] }).success).toBe(false);
    expect(ThreadListSchema.safeParse([{ ...detached, messages: undefined, last_message_at: date }]).success).toBe(false);
  });
});

describe("shared workspace transport", () => {
  test("reads exact CSRF cookie, never uses auth session as CSRF", () => {
    expect(readCsrfCookie("cardalog_session=secret; cardalog_csrf=one%20two")).toBe("one two");
    expect(readCsrfCookie("cardalog_session=secret; other_cardalog_csrf=bogus")).toBeNull();
    expect(readCsrfCookie("cardalog_csrf=%A")).toBeNull();
  });

  test("keeps the same delivery key for an identical explicit retry only", () => {
    const keys = vi.fn().mockReturnValueOnce("key-1").mockReturnValueOnce("key-2").mockReturnValueOnce("key-3");
    const first = mutationAttempt(null, "send", { body: "one", conversation }, keys);
    expect(mutationAttempt(first, "send", { body: "one", conversation }, keys)).toEqual(first);
    expect(mutationAttempt(first, "send", { body: "two", conversation }, keys).key).toBe("key-2");
    expect(mutationAttempt(first, "report", { body: "one", conversation }, keys).key).toBe("key-3");
    expect(keys).toHaveBeenCalledTimes(3);
  });

  test("credentials stay same-origin; private reads are no-store and response contracts are strict", async () => {
    const preferences = { preferred_game: "MTG", profile_public: false, inventory_public: false };
    const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ ok: true, data: preferences }))
      .mockResolvedValueOnce(Response.json({ ok: true, data: { ...preferences, foreign_user: stranger } }))
      .mockResolvedValueOnce(Response.json({ ok: false, error: { code: "unexpected private server text" } }, { status: 503 }));
    vi.stubGlobal("fetch", fetcher);
    expect(await readSocial("/api/account/preferences", PreferencesSchema)).toEqual(preferences);
    expect(fetcher.mock.calls[0]?.[1]).toMatchObject({ cache: "no-store", credentials: "same-origin" });
    await expect(readSocial("/api/account/preferences", PreferencesSchema)).rejects.toMatchObject({ code: "UNAVAILABLE" });
    await expect(readSocial("/api/account/preferences", PreferencesSchema)).rejects.toMatchObject({ message: "UNAVAILABLE" });
  });

  test("guarded account mutation supplies readable CSRF token, PUT method and JSON body", async () => {
    const prefs = { preferred_game: "LORCANA", profile_public: false, inventory_public: false };
    const fetcher = vi.fn().mockResolvedValue(Response.json({ ok: true, data: prefs }));
    vi.stubGlobal("fetch", fetcher);
    vi.stubGlobal("document", { cookie: "cardalog_csrf=fixture-csrf" });
    expect(await writeSocial("/api/account/preferences", prefs, PreferencesSchema, { method: "PUT", csrf: true })).toEqual(prefs);
    expect(fetcher).toHaveBeenCalledTimes(1);
    const headers = fetcher.mock.calls[0]?.[1]?.headers as Headers;
    expect(headers.get("X-CSRF-Token")).toBe("fixture-csrf");
    expect(headers.get("Content-Type")).toBe("application/json");
    expect(fetcher.mock.calls[0]?.[1]).toMatchObject({ method: "PUT", body: JSON.stringify(prefs), cache: "no-store", credentials: "same-origin" });
  });
});
