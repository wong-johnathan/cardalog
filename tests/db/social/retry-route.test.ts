import { expect, test, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { socialFixture } from "./fixture";
vi.mock("server-only", () => ({}));

const request = (path: string, body: unknown, token: string) => new Request(`https://cardalog.test${path}`, {
  method: "POST", headers: { origin: "https://cardalog.test", "content-type": "application/json", cookie: `cardalog_session=${token}` }, body: JSON.stringify(body),
});

test("T03 real-session new-key and parallel enquiries converge without resetting markers", async () => {
  vi.resetModules();
  const f = await socialFixture();
  const previous = process.env.DATABASE_URL;
  const runtime = await import("../../../src/server/messages/runtime");
  const { POST } = await import("../../../app/api/messages/enquire/route");
  try {
    process.env.DATABASE_URL = f.roleUrl;
    await f.db.c.query(`ALTER ROLE "${f.role}" SET search_path TO "${f.db.schema}"`);
    const enquire = (key: string) => POST(request("/api/messages/enquire", { listing_id: f.ids.listing, idempotency_key: key }, f.tokens.buyer));
    const responses = await Promise.all([enquire("parallel-a"), enquire("parallel-b")]);
    expect(responses.map(r => r.status)).toEqual([200, 200]);
    const bodies = await Promise.all(responses.map(r => r.json()));
    const cid = bodies[0].data.conversation_id;
    expect(bodies[1].data.conversation_id).toBe(cid);
    const message = await f.sellerMessages.send({ conversation_id: cid, body: "later", idempotency_key: "later" });
    await f.buyerMessages.read({ conversation_id: cid, last_read_message_id: message.accepted.resource_id, idempotency_key: "read-later" });
    const before = (await f.db.c.query('SELECT * FROM "ReadWatermark" ORDER BY user_id')).rows;
    for (const key of ["parallel-a", "parallel-b", "new-sequential"]) {
      const response = await enquire(key);
      expect(response.status).toBe(200);
      expect((await response.json()).data.conversation_id).toBe(cid);
    }
    expect((await f.db.c.query('SELECT * FROM "ReadWatermark" ORDER BY user_id')).rows).toEqual(before);
    expect((await f.db.c.query('SELECT count(*)::int n FROM "Conversation"')).rows[0].n).toBe(1);
    expect((await f.db.c.query('SELECT count(*)::int n FROM "Message" WHERE kind=\'SYSTEM\'')).rows[0].n).toBe(1);
    expect((await f.db.c.query('SELECT count(*)::int n FROM "MutationReceipt" WHERE command=\'MessageEnquire.v1\'')).rows[0].n).toBe(3);
  } finally {
    if (previous === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = previous;
    try { await runtime.getRuntime().db.$disconnect(); } catch { /* uninitialized */ }
    await f.close();
  }
});

test("T03 committed enquiry recovers after listing close while changed payload conflicts and a new key has no effects", async () => {
  vi.resetModules();
  const f = await socialFixture();
  const previous = process.env.DATABASE_URL;
  const messagesRuntime = await import("../../../src/server/messages/runtime");
  const moderationRuntime = await import("../../../src/server/moderation/runtime");
  const { POST: enquirePost } = await import("../../../app/api/messages/enquire/route");
  try {
    process.env.DATABASE_URL = f.roleUrl;
    await f.db.c.query(`ALTER ROLE "${f.role}" SET search_path TO "${f.db.schema}"`);
    const otherListing = randomUUID();
    await f.db.c.query('ALTER TABLE "Listing" DISABLE TRIGGER guard_admit');
    await f.db.c.query('INSERT INTO "Listing"(id,seller_id,variant_id,condition,quantity,unit_price_cents,status) SELECT $1,seller_id,variant_id,condition,quantity,unit_price_cents,status FROM "Listing" WHERE id=$2', [otherListing, f.ids.listing]);
    await f.db.c.query('ALTER TABLE "Listing" ENABLE TRIGGER guard_admit');
    const original = { listing_id: f.ids.listing, idempotency_key: "accepted-before-close" };
    const first = await enquirePost(request("/api/messages/enquire", original, f.tokens.buyer));
    expect(first.status).toBe(200);
    const accepted = await first.json();
    const report = await f.buyerModeration.createReport({ target_kind: "LISTING", target_id: f.ids.listing, reason: "close it", idempotency_key: "close-report" });
    await f.operatorModeration.act({ report_id: report.current.report_id, action: "HIDE_LISTING", reason: "confirmed", idempotency_key: "close-action" });

    const replay = await enquirePost(request("/api/messages/enquire", original, f.tokens.buyer));
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual(accepted);
    expect((await enquirePost(request("/api/messages/enquire", { ...original, listing_id: otherListing }, f.tokens.buyer))).status).toBe(409);
    const before = await f.db.c.query(`SELECT
      (SELECT count(*)::int FROM "Conversation") conversations,
      (SELECT count(*)::int FROM "Message" WHERE kind='SYSTEM') systems,
      (SELECT count(*)::int FROM "MutationReceipt" WHERE command='MessageEnquire.v1') receipts`);
    const refused = await enquirePost(request("/api/messages/enquire", { listing_id: f.ids.listing, idempotency_key: "new-after-close" }, f.tokens.buyer));
    expect(refused.status).toBe(404);
    expect(await refused.json()).toEqual({ ok: false, error: { code: "NOT_FOUND" } });
    expect((await f.db.c.query(`SELECT
      (SELECT count(*)::int FROM "Conversation") conversations,
      (SELECT count(*)::int FROM "Message" WHERE kind='SYSTEM') systems,
      (SELECT count(*)::int FROM "MutationReceipt" WHERE command='MessageEnquire.v1') receipts`)).rows).toEqual(before.rows);
  } finally {
    if (previous === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = previous;
    try { await messagesRuntime.getRuntime().db.$disconnect(); } catch { /* uninitialized */ }
    try { await moderationRuntime.getRuntime().db.$disconnect(); } catch { /* uninitialized */ }
    await f.close();
  }
});

test("T03 real-session send replay/conflict and disabled counterpart are domain denials", async () => {
  vi.resetModules();
  const f = await socialFixture();
  const previous = process.env.DATABASE_URL;
  const runtime = await import("../../../src/server/messages/runtime");
  const { POST } = await import("../../../app/api/messages/send/route");
  try {
    process.env.DATABASE_URL = f.roleUrl;
    await f.db.c.query(`ALTER ROLE "${f.role}" SET search_path TO "${f.db.schema}"`);
    const c = (await f.buyerMessages.enquire({ listing_id: f.ids.listing, idempotency_key: "thread" })).current.conversation_id;
    const input = { conversation_id: c, body: "once", idempotency_key: "send" };
    const invoke = (body: unknown, token = f.tokens.buyer) => POST(request("/api/messages/send", body, token));
    const first = await invoke(input);
    expect(first.status).toBe(200);
    const body = await first.json();
    const replay = await invoke(input);
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual(body);
    expect((await invoke({ ...input, body: "changed" })).status).toBe(409);
    const report = await f.buyerModeration.createReport({ target_kind: "USER", target_id: f.ids.seller, reason: "reported", idempotency_key: "report-seller" });
    await f.operatorModeration.act({ report_id: report.current.report_id, action: "DISABLE_USER", reason: "disable", idempotency_key: "disable-seller" });
    const denied = await invoke({ ...input, idempotency_key: "disabled-send" });
    expect(denied.status).toBe(403);
    expect(await denied.json()).toEqual({ ok: false, error: { code: "FORBIDDEN" } });
    expect((await invoke(input, f.tokens.seller)).status).toBe(401);
    expect((await f.db.c.query('SELECT count(*)::int n FROM "Message" WHERE kind=\'TEXT\'')).rows[0].n).toBe(1);
    expect((await f.db.c.query('SELECT count(*)::int n FROM "MutationReceipt" WHERE command=\'MessageSend.v1\'')).rows[0].n).toBe(1);
  } finally {
    if (previous === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = previous;
    try { await runtime.getRuntime().db.$disconnect(); } catch { /* uninitialized */ }
    await f.close();
  }
});

test.each(["HIDE_LISTING", "DISABLE_USER"] as const)("T05 real-session committed %s recovers only matching key/payload and target", async action => {
  vi.resetModules();
  const f = await socialFixture();
  const previous = process.env.DATABASE_URL;
  const runtime = await import("../../../src/server/moderation/runtime");
  const { POST } = await import("../../../app/api/moderation/act/route");
  try {
    process.env.DATABASE_URL = f.roleUrl;
    await f.db.c.query(`ALTER ROLE "${f.role}" SET search_path TO "${f.db.schema}"`);
    if (action === "HIDE_LISTING") {
      await f.db.c.query('ALTER TABLE "Listing" DISABLE TRIGGER guard_admit');
      await f.db.c.query('UPDATE "Listing" SET quantity=3 WHERE id=$1', [f.ids.listing]);
      await f.db.c.query('ALTER TABLE "Listing" ENABLE TRIGGER guard_admit');
    }
    const report = await f.buyerModeration.createReport({ target_kind: action === "HIDE_LISTING" ? "LISTING" : "USER", target_id: action === "HIDE_LISTING" ? f.ids.listing : f.third, reason: "reported", idempotency_key: "report" });
    const input = { report_id: report.current.report_id, action, reason: "accepted", idempotency_key: "action" };
    const invoke = (data: unknown, token = f.tokens.operator) => POST(request("/api/moderation/act", data, token));
    expect((await invoke({ ...input, action: action === "HIDE_LISTING" ? "DISABLE_USER" : "HIDE_LISTING", idempotency_key: "wrong-kind" })).status).toBe(403);
    expect((await f.db.c.query('SELECT status FROM "Report" WHERE id=$1', [input.report_id])).rows[0].status).toBe("OPEN");
    const first = await invoke(input);
    expect(first.status).toBe(200);
    const body = await first.json();
    const before = (await f.db.c.query('SELECT row_to_json(u) v FROM "User" u ORDER BY id')).rows;
    const sessions = (await f.db.c.query('SELECT * FROM "Session" ORDER BY id')).rows;
    const retry = await invoke(input);
    expect(retry.status).toBe(200);
    expect(await retry.json()).toEqual(body);
    expect((await invoke({ ...input, reason: "changed" })).status).toBe(409);
    expect((await invoke({ ...input, action: action === "HIDE_LISTING" ? "DISABLE_USER" : "HIDE_LISTING" })).status).toBe(409);
    expect((await invoke({ ...input, idempotency_key: "new-action" })).status).toBe(404);
    expect((await invoke({ ...input, target_id: f.ids.buyer })).status).toBe(422);
    expect((await invoke(input, f.tokens.buyer)).status).toBe(403);
    expect((await f.db.c.query('SELECT count(*)::int n FROM "ModerationAction"')).rows[0].n).toBe(1);
    expect((await f.db.c.query('SELECT count(*)::int n FROM "MutationReceipt" WHERE command=\'ModerationAct.v1\'')).rows[0].n).toBe(1);
    if (action === "HIDE_LISTING") {
      expect((await f.db.c.query('SELECT quantity,status,version FROM "Listing" WHERE id=$1', [f.ids.listing])).rows[0])
        .toEqual({ quantity: 0, status: "CLOSED", version: 1 });
    }
    expect((await f.db.c.query('SELECT row_to_json(u) v FROM "User" u ORDER BY id')).rows).toEqual(before);
    expect((await f.db.c.query('SELECT * FROM "Session" ORDER BY id')).rows).toEqual(sessions);
  } finally {
    if (previous === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = previous;
    try { await runtime.getRuntime().db.$disconnect(); } catch { /* uninitialized */ }
    await f.close();
  }
});
