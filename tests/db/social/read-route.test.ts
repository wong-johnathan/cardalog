import { randomUUID } from "node:crypto";
import { expect, test, vi } from "vitest";

import { socialFixture } from "./fixture";

vi.mock("server-only", () => ({}));
const origin = "https://cardalog.test";
const request = (body: unknown, token?: string) => new Request(`${origin}/api/messages/read`, {
  method: "POST", headers: { "content-type": "application/json", origin, ...(token ? { cookie: `cardalog_session=${token}` } : {}) }, body: JSON.stringify(body),
});

test("real-session ACKs are monotone, other-party only, and user/thread scoped", async () => {
  vi.resetModules();
  const { POST } = await import("../../../app/api/messages/read/route");
  const { getRuntime } = await import("../../../src/server/messages/runtime");
  const f = await socialFixture();
  const previous = process.env.DATABASE_URL;
  try {
    process.env.DATABASE_URL = f.roleUrl;
    await f.db.c.query(`ALTER ROLE "${f.role}" SET search_path TO "${f.db.schema}"`);
    const c = (await f.buyerMessages.enquire({ listing_id: f.ids.listing, idempotency_key: "ack-thread" })).current.conversation_id;
    const send = async (key: string) => (await f.sellerMessages.send({ conversation_id: c, body: key, idempotency_key: key })).accepted.resource_id;
    const m1 = await send("ack-m1"), m2 = await send("ack-m2");
    const own = (await f.buyerMessages.send({ conversation_id: c, body: "own", idempotency_key: "ack-own" })).accepted.resource_id;
    const ack = (id: string, key: string, token = f.tokens.buyer, conversation = c) => POST(request({ conversation_id: conversation, last_read_message_id: id, idempotency_key: key }, token));
    const marker = async (user = f.ids.buyer) => (await f.db.c.query('SELECT last_read_message_id FROM "ReadWatermark" WHERE user_id=$1 AND conversation_id=$2', [user, c])).rows;
    expect((await ack(m2, "new")).status).toBe(200);
    expect((await ack(m1, "old")).status).toBe(200);
    expect(await marker()).toEqual([{ last_read_message_id: m2 }]);
    for (const key of ["new", "duplicate-new-key"]) expect((await ack(m2, key)).status).toBe(200);
    const m3 = await send("ack-m3");
    expect((await ack(m1, "old")).status).toBe(200);
    expect((await ack(own, "own-refused")).status).toBe(404);
    expect((await ack(randomUUID(), "missing-refused")).status).toBe(404);
    const stranger = await ack(m3, "stranger", f.tokens.third);
    const missingThread = await ack(m3, "missing-thread", f.tokens.third, randomUUID());
    expect(stranger.status).toBe(404);
    expect(await stranger.text()).toBe(await missingThread.text());
    expect((await POST(request({ conversation_id: c, last_read_message_id: m3, user_id: f.ids.seller, idempotency_key: "forged-user" }, f.tokens.buyer))).status).toBe(422);
    expect((await POST(request({ conversation_id: c, last_read_message_id: m3, created_at: "2099-01-01T00:00:00Z", idempotency_key: "forged-time" }, f.tokens.buyer))).status).toBe(422);
    expect((await POST(request({ conversation_id: c, last_read_message_id: m3, idempotency_key: "anonymous" }))).status).toBe(401);
    // Same listing, distinct buyer: a legitimate second thread, not a fabricated FK.
    const other = (await f.thirdMessages.enquire({ listing_id: f.ids.listing, idempotency_key: "other-thread" })).current.conversation_id;
    const otherMessage = (await f.sellerMessages.send({ conversation_id: other, body: "other", idempotency_key: "other-message" })).accepted.resource_id;
    expect((await ack(otherMessage, "cross-thread")).status).toBe(404);
    expect(await marker()).toEqual([{ last_read_message_id: m2 }]);
    expect(await marker(f.ids.seller)).toEqual([]);
    expect((await f.buyerMessages.readThread(c)).unread_count).toBe(1);
    expect((await f.buyerMessages.listThreads()).find(t => t.conversation_id === c)?.unread_count).toBe(1);
    expect((await f.thirdMessages.readThread(other)).unread_count).toBe(1);
    expect((await f.db.c.query("SELECT count(*)::int n FROM \"MutationReceipt\" WHERE command='MessageRead.v1'")).rows[0].n).toBe(3);
  } finally {
    if (previous === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = previous;
    try { await getRuntime().db.$disconnect(); } catch { /* runtime may not be initialized */ }
    await f.close();
  }
});

test("enquiry SYSTEM event counts for seller and emitted non-RFC identity round-trips through ACK", async () => {
  vi.resetModules();
  const { POST } = await import("../../../app/api/messages/read/route");
  const { getRuntime } = await import("../../../src/server/messages/runtime");
  const f = await socialFixture();
  const previous = process.env.DATABASE_URL;
  try {
    process.env.DATABASE_URL = f.roleUrl;
    await f.db.c.query(`ALTER ROLE "${f.role}" SET search_path TO "${f.db.schema}"`);
    const thread = (await f.buyerMessages.enquire({ listing_id: f.ids.listing, idempotency_key: "system-thread" })).current;
    const c = thread.conversation_id;
    // Preserve a deterministic PostgreSQL UUID that strict RFC validation rejects.
    // Fixture-only identity replacement; no event or watermark semantics are seeded.
    const id = "f9c214df-fb86-8012-2414-b7c203ff0b4c";
    await f.db.c.query('BEGIN');
    await f.db.c.query('ALTER TABLE "ReadWatermark" DISABLE TRIGGER guard_admit');
    await f.db.c.query('ALTER TABLE "Message" DISABLE TRIGGER guard_admit');
    await f.db.c.query('DELETE FROM "ReadWatermark" WHERE conversation_id=$1', [c]);
    await f.db.c.query('UPDATE "Message" SET id=$1 WHERE conversation_id=$2', [id, c]);
    await f.db.c.query('INSERT INTO "ReadWatermark" VALUES ($1,$2,$3)', [f.ids.buyer, c, id]);
    await f.db.c.query('ALTER TABLE "ReadWatermark" ENABLE TRIGGER guard_admit');
    await f.db.c.query('ALTER TABLE "Message" ENABLE TRIGGER guard_admit');
    await f.db.c.query('COMMIT');
    expect((await f.buyerMessages.readThread(c)).unread_count).toBe(0);
    const sellerThread = await f.sellerMessages.readThread(c);
    expect(sellerThread.messages).toEqual([expect.objectContaining({ kind: "SYSTEM", sender_id: null, message_id: id })]);
    expect(sellerThread.unread_count).toBe(1);
    expect((await f.sellerMessages.listThreads())[0]!.unread_count).toBe(1);
    const body = { conversation_id: c, last_read_message_id: sellerThread.messages[0]!.message_id, idempotency_key: "system-read" };
    expect((await POST(request({ ...body, idempotency_key: "own-system" }, f.tokens.buyer))).status).toBe(404);
    for (let n = 0; n < 2; n++) {
      const result = await POST(request(body, f.tokens.seller));
      expect(result.status).toBe(200);
      expect((await result.json()).data.unread_count).toBe(0);
    }
    expect((await f.sellerMessages.listThreads())[0]!.unread_count).toBe(0);
    expect((await f.db.c.query('SELECT last_read_message_id FROM "ReadWatermark" WHERE user_id=$1 AND conversation_id=$2', [f.ids.seller, c])).rows).toEqual([{ last_read_message_id: id }]);
  } finally {
    if (previous === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = previous;
    try { await getRuntime().db.$disconnect(); } catch { /* runtime may not be initialized */ }
    await f.close();
  }
});
