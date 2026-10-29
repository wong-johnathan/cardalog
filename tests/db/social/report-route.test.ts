import { randomUUID } from "node:crypto";
import { expect, test, vi } from "vitest";
import { GET, POST } from "../../../app/api/reports/route";
import { getRuntime } from "../../../src/server/moderation/runtime";
import { socialFixture } from "./fixture";

vi.mock("server-only", () => ({}));

const origin = "https://cardalog.test";
const post = (body: unknown, token?: string, requestOrigin = origin) => new Request(`${origin}/api/reports`, {
  method: "POST",
  headers: {
    "content-type": "application/json",
    origin: requestOrigin,
    ...(token ? { cookie: `cardalog_session=${token}` } : {}),
  },
  body: JSON.stringify(body),
});

test("POST /api/reports hides private-message existence and preserves participant report scope", async () => {
  const f = await socialFixture();
  const previousDatabaseUrl = process.env.DATABASE_URL;
  try {
    process.env.DATABASE_URL = f.roleUrl;
    await f.db.c.query(`ALTER ROLE "${f.role}" SET search_path TO "${f.db.schema}"`);

    const conversation = await f.buyerMessages.enquire({ listing_id: f.ids.listing, idempotency_key: "report-route-thread" });
    const sent = await f.buyerMessages.send({ conversation_id: conversation.current.conversation_id, body: "private report target", idempotency_key: "report-route-message" });
    const messageId = sent.current.messages.at(-1)!.message_id;
    const nonexistentId = randomUUID();
    const baseline = async () => ({
      reports: Number((await f.db.c.query('SELECT count(*) n FROM "Report"')).rows[0].n),
      receipts: Number((await f.db.c.query("SELECT count(*) n FROM \"MutationReceipt\" WHERE command='ReportCreate.v1'")).rows[0].n),
      messages: Number((await f.db.c.query('SELECT count(*) n FROM "Message"')).rows[0].n),
      conversations: Number((await f.db.c.query('SELECT count(*) n FROM "Conversation"')).rows[0].n),
    });
    const beforeRefusals = await baseline();

    expect((await POST(post({ target_kind: "MESSAGE", target_id: messageId, reason: "private", idempotency_key: "anonymous" }))).status).toBe(401);
    expect((await POST(post({ target_kind: "MESSAGE", target_id: messageId, reason: "private", idempotency_key: "cross-site" }, f.tokens.third, "https://attacker.test"))).status).toBe(403);

    for (const [name, token] of [["stranger", f.tokens.third], ["operator", f.tokens.operator]] as const) {
      const existing = await POST(post({ target_kind: "MESSAGE", target_id: messageId, reason: "private", idempotency_key: `${name}-existing` }, token));
      const missing = await POST(post({ target_kind: "MESSAGE", target_id: nonexistentId, reason: "private", idempotency_key: `${name}-missing` }, token));
      expect({ status: existing.status, headers: [...existing.headers], body: await existing.text() }).toEqual({
        status: missing.status,
        headers: [...missing.headers],
        body: await missing.text(),
      });
      expect(existing.status).toBe(404);
    }
    expect(await baseline()).toEqual(beforeRefusals);

    const buyerInput = { target_kind: "MESSAGE", target_id: messageId, reason: "buyer report", idempotency_key: "buyer-message-report" } as const;
    const buyerReport = await POST(post(buyerInput, f.tokens.buyer));
    expect(buyerReport.status).toBe(200);
    expect((await buyerReport.json()).data).toMatchObject({ reporter_id: f.ids.buyer, target_kind: "MESSAGE", target_id: messageId, status: "OPEN" });
    const replay = await POST(post(buyerInput, f.tokens.buyer));
    expect(replay.status).toBe(200);

    const sellerReport = await POST(post({ target_kind: "MESSAGE", target_id: messageId, reason: "seller report", idempotency_key: "seller-message-report" }, f.tokens.seller));
    expect(sellerReport.status).toBe(200);
    expect((await sellerReport.json()).data).toMatchObject({ reporter_id: f.ids.seller, target_kind: "MESSAGE", target_id: messageId, status: "OPEN" });

    for (const [target_kind, target_id] of [["LISTING", f.ids.listing], ["USER", f.third]] as const) {
      const response = await POST(post({ target_kind, target_id, reason: `${target_kind} scope`, idempotency_key: `${target_kind.toLowerCase()}-scope` }, f.tokens.buyer));
      expect(response.status).toBe(200);
      expect((await response.json()).data).toMatchObject({ reporter_id: f.ids.buyer, target_kind, target_id, status: "OPEN" });
    }

    const queue = await GET(new Request(`${origin}/api/reports`, { headers: { cookie: `cardalog_session=${f.tokens.operator}` } }));
    expect(queue.status).toBe(200);
    const reports = (await queue.json()).data as Array<{ target_kind: string; target_id: string }>;
    expect(reports.filter((report) => report.target_kind === "MESSAGE" && report.target_id === messageId)).toHaveLength(2);
    expect(reports).not.toContainEqual(expect.objectContaining({ target_id: nonexistentId }));
    expect((await f.db.c.query("SELECT count(*)::int n FROM \"Report\" WHERE target_kind='MESSAGE' AND target_id=$1", [messageId])).rows[0].n).toBe(2);
  } finally {
    if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = previousDatabaseUrl;
    try { await getRuntime().db.$disconnect(); } catch { /* runtime may be uninitialized */ }
    await f.close();
  }
});