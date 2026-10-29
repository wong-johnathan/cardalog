import { randomUUID } from "node:crypto";
import { expect, test, vi } from "vitest";
import { socialFixture } from "./fixture";
vi.mock("server-only", () => ({}));
const origin = "https://cardalog.test";
const get = (path: string, token?: string) => new Request(`${origin}${path}`, { headers: token ? { cookie: `cardalog_session=${token}` } : {} });
const post = (path: string, body: unknown, token?: string) => new Request(`${origin}${path}`, {
  method: "POST", headers: { origin, "content-type": "application/json", ...(token ? { cookie: `cardalog_session=${token}` } : {}) }, body: JSON.stringify(body),
});
const snapshot = async (response: Response) => ({ status: response.status, headers: [...response.headers], body: await response.text() });

test("T01 complete real-session thread/send/read identity oracle matrix and report-only operator queue", async () => {
  vi.resetModules();
  const f = await socialFixture();
  const previous = process.env.DATABASE_URL;
  const messages = await import("../../../src/server/messages/runtime");
  const moderation = await import("../../../src/server/moderation/runtime");
  const { GET: thread } = await import("../../../app/api/messages/thread/route");
  const { GET: threads } = await import("../../../app/api/messages/threads/route");
  const { POST: send } = await import("../../../app/api/messages/send/route");
  const { POST: read } = await import("../../../app/api/messages/read/route");
  const { POST: enquire } = await import("../../../app/api/messages/enquire/route");
  const { GET: reports } = await import("../../../app/api/reports/route");
  try {
    process.env.DATABASE_URL = f.roleUrl;
    await f.db.c.query(`ALTER ROLE "${f.role}" SET search_path TO "${f.db.schema}"`);
    const c = (await f.buyerMessages.enquire({ listing_id: f.ids.listing, idempotency_key: "thread" })).current;
    const cid = c.conversation_id, mid = c.messages[0]!.message_id;
    const before = (await f.db.c.query('SELECT (SELECT count(*)::int FROM "MutationReceipt") receipts,(SELECT count(*)::int FROM "Message") messages,(SELECT count(*)::int FROM "Conversation") conversations,(SELECT count(*)::int FROM "ReadWatermark") markers')).rows;
    for (const token of [f.tokens.third, f.tokens.operator, undefined]) {
      const status = token ? 404 : 401;
      const cases = [
        (id: string) => thread(get(`/api/messages/thread?conversation_id=${id}`, token)),
        (id: string) => send(post("/api/messages/send", { conversation_id: id, body: "private", idempotency_key: "denied-send" }, token)),
        (id: string) => read(post("/api/messages/read", { conversation_id: id, last_read_message_id: mid, idempotency_key: "denied-read" }, token)),
      ];
      for (const invoke of cases) {
        const existing = await snapshot(await invoke(cid));
        expect(existing.status).toBe(status);
        expect(existing.body).toBe(JSON.stringify({ ok: false, error: { code: token ? "NOT_FOUND" : "UNAUTHENTICATED" } }));
        expect(existing).toEqual(await snapshot(await invoke(randomUUID())));
      }
      const list = await threads(get("/api/messages/threads", token));
      expect(list.status).toBe(token ? 200 : 401);
      if (token) expect(await list.json()).toEqual({ ok: true, data: [] });
    }
    expect((await enquire(post("/api/messages/enquire", { listing_id: f.ids.listing, idempotency_key: "self" }, f.tokens.seller))).status).toBe(403);
    expect((await reports(get("/api/reports", f.tokens.buyer))).status).toBe(403);
    expect((await f.db.c.query('SELECT (SELECT count(*)::int FROM "MutationReceipt") receipts,(SELECT count(*)::int FROM "Message") messages,(SELECT count(*)::int FROM "Conversation") conversations,(SELECT count(*)::int FROM "ReadWatermark") markers')).rows).toEqual(before);
    for (const token of [f.tokens.buyer, f.tokens.seller]) {
      const response = await thread(get(`/api/messages/thread?conversation_id=${cid}`, token));
      expect(response.status).toBe(200);
      const data = (await response.json()).data;
      expect(Object.keys(data).sort()).toEqual(["conversation_id", "listing_id", "buyer_id", "seller_id", "unread_count", "messages"].sort());
      expect(Object.keys(data.messages[0]).sort()).toEqual(["message_id", "conversation_id", "sender_id", "kind", "body", "created_at"].sort());
      const list = await threads(get("/api/messages/threads", token));
      expect(list.status).toBe(200);
      expect((await list.json()).data.map((r: { conversation_id: string }) => r.conversation_id)).toEqual([cid]);
    }
    await f.buyerModeration.createReport({ target_kind: "LISTING", target_id: f.ids.listing, reason: "scope", idempotency_key: "report" });
    const expanded = await reports(get("/api/reports?include=messages,collection,deals,profile", f.tokens.operator));
    expect(expanded.status).toBe(200);
    const queue = (await expanded.json()).data;
    expect(queue).toHaveLength(1);
    expect(Object.keys(queue[0]).sort()).toEqual(["report_id", "reporter_id", "target_kind", "target_id", "reason", "status"].sort());
  } finally {
    if (previous === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = previous;
    for (const runtime of [messages, moderation]) { try { await runtime.getRuntime().db.$disconnect(); } catch { /* uninitialized */ } }
    await f.close();
  }
});
