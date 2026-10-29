import { expect, test, vi } from "vitest";
import { socialFixture } from "./fixture";
vi.mock("server-only", () => ({}));
const request = (body: unknown, token: string) => new Request("https://cardalog.test/api/reviews", {
  method: "POST", headers: { origin: "https://cardalog.test", "content-type": "application/json", cookie: `cardalog_session=${token}` }, body: JSON.stringify(body),
});

test.each([true, false])("T07 real-session review pending/participant/duplicate and authoritative aggregate, pending=%s", async pending => {
  vi.resetModules();
  const f = await socialFixture(pending);
  const previous = process.env.DATABASE_URL;
  const runtime = await import("../../../src/server/trust/runtime");
  const { POST } = await import("../../../app/api/reviews/route");
  try {
    process.env.DATABASE_URL = f.roleUrl;
    await f.db.c.query(`ALTER ROLE "${f.role}" SET search_path TO "${f.db.schema}"`);
    const input = { reservation_id: f.ids.reservation, rating: 5, body: "<script>private review</script>", idempotency_key: "buyer-review" };
    expect((await POST(request(input, f.tokens.third))).status).toBe(403);
    if (pending) {
      expect((await POST(request(input, f.tokens.buyer))).status).toBe(403);
      expect((await POST(request(input, f.tokens.seller))).status).toBe(403);
      expect((await f.db.c.query('SELECT count(*)::int n FROM "Review"')).rows[0].n).toBe(0);
      expect((await f.db.c.query('SELECT count(*)::int n FROM "MutationReceipt" WHERE command=\'ReviewCreate.v1\'')).rows[0].n).toBe(0);
    } else {
      const first = await POST(request(input, f.tokens.buyer));
      expect(first.status).toBe(200);
      const body = await first.json();
      // Transport preserves content as JSON; F3 owns actual escaping/rendering.
      expect(body.data.body).toBe(input.body);
      const replay = await POST(request(input, f.tokens.buyer));
      expect(replay.status).toBe(200);
      expect(await replay.json()).toEqual(body);
      expect((await POST(request({ ...input, rating: 1 }, f.tokens.buyer))).status).toBe(409);
      // A new-key business duplicate is a deterministic domain conflict, never
      // an outage and never a second review or orphan receipt.
      const duplicate = await POST(request({ ...input, idempotency_key: "new-review" }, f.tokens.buyer));
      expect(duplicate.status).toBe(409);
      expect(await duplicate.json()).toEqual({ ok: false, error: { code: "REVIEW_EXISTS" } });
      const changedDuplicate = await POST(request({ ...input, rating: 1, body: "changed", idempotency_key: "changed-review" }, f.tokens.buyer));
      expect(changedDuplicate.status).toBe(409);
      expect(await changedDuplicate.json()).toEqual({ ok: false, error: { code: "REVIEW_EXISTS" } });
      const seller = await POST(request({ ...input, rating: 3, body: null, idempotency_key: "seller-review" }, f.tokens.seller));
      expect(seller.status).toBe(200);
      expect((await f.db.c.query('SELECT reviewer_id,count(*)::int n FROM "Review" GROUP BY reviewer_id ORDER BY reviewer_id')).rows).toEqual([f.ids.buyer, f.ids.seller].sort().map(reviewer_id => ({ reviewer_id, n: 1 })));
      expect((await f.db.c.query('SELECT count(*)::int n,sum(rating)::int total,avg(rating)::float8 average FROM "Review"')).rows).toEqual([{ n: 2, total: 8, average: 4 }]);
      expect((await f.db.c.query('SELECT count(*)::int n FROM "MutationReceipt" WHERE command=\'ReviewCreate.v1\'')).rows[0].n).toBe(2);
    }
  } finally {
    if (previous === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = previous;
    try { await runtime.getRuntime().db.$disconnect(); } catch { /* uninitialized */ }
    await f.close();
  }
});
