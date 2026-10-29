import { randomUUID } from "node:crypto";
import { expect, test, vi } from "vitest";
import { socialFixture } from "./fixture";
vi.mock("server-only", () => ({}));

const origin = "https://cardalog.test";
const request = (path: string, body: unknown, token?: string) => new Request(`${origin}${path}`, {
  method: "POST", headers: { origin, "content-type": "application/json", ...(token ? { cookie: `cardalog_session=${token}` } : {}) }, body: JSON.stringify(body),
});

test("real-session send/report/reference success, replay and refusal have closed logs, metadata and egress", async () => {
  vi.resetModules();
  const f = await socialFixture();
  const previous = process.env.DATABASE_URL;
  const messages = await import("../../../src/server/messages/runtime");
  const moderation = await import("../../../src/server/moderation/runtime");
  const trust = await import("../../../src/server/trust/runtime");
  const { POST: send } = await import("../../../app/api/messages/send/route");
  const { POST: report } = await import("../../../app/api/reports/route");
  const { POST: reference } = await import("../../../app/api/references/route");
  const { createLogger } = await import("../../../src/server/logging/logger");
  const captured: string[] = [];
  const spies = (["log", "info", "warn", "error", "debug"] as const).map((level) => vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { captured.push(args.map(String).join(" ")); }));
  const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("UNEXPECTED_OUTBOUND"));
  const secrets = ["PRIVATE_MESSAGE_T06", "PRIVATE_REPORT_T06", "PRIVATE_REFERENCE_T06"];
  let evidence: Record<string, unknown> | undefined;
  try {
    process.env.DATABASE_URL = f.roleUrl;
    await f.db.c.query(`ALTER ROLE "${f.role}" SET search_path TO "${f.db.schema}"`);
    const thread = await f.buyerMessages.enquire({ listing_id: f.ids.listing, idempotency_key: "privacy-enquire" });
    const id = thread.current.conversation_id;
    // Positive control: prove that the real console sink is captured, even
    // though social routes deliberately do not log request/response DTOs.
    createLogger().info("auth.session_resolve", { request_id: "privacy-control", outcome: "ok" });
    expect(captured).toEqual(['{"level":"info","event":"auth.session_resolve","request_id":"privacy-control","outcome":"ok"}']);
    const successControlLines = [...captured];
    captured.length = 0;
    const cases = [
      { path: "/api/messages/send", route: send, data: { conversation_id: id, body: secrets[0], idempotency_key: "privacy-send" }, secret: secrets[0]!, changed: { body: "CHANGED_PRIVATE_MESSAGE_T06" } },
      { path: "/api/reports", route: report, data: { target_kind: "LISTING", target_id: f.ids.listing, reason: secrets[1], idempotency_key: "privacy-report" }, secret: secrets[1]!, changed: { reason: "CHANGED_PRIVATE_REPORT_T06" } },
      { path: "/api/references", route: reference, data: { subject_id: f.ids.seller, body: secrets[2], idempotency_key: "privacy-reference" }, secret: secrets[2]!, changed: { body: "CHANGED_PRIVATE_REFERENCE_T06" } },
    ];
    for (const c of cases) {
      for (let attempt = 0; attempt < 2; attempt++) {
        const response = await c.route(request(c.path, c.data, f.tokens.buyer));
        expect(response.status).toBe(200);
        // Confidential data belongs only in this explicitly authorized DTO.
        expect(await response.text()).toContain(c.secret);
        expect(JSON.stringify([...response.headers])).not.toContain(c.secret);
      }
      const denied = await c.route(request(c.path, c.data));
      expect(denied.status).toBe(401);
      expect(await denied.text()).toBe('{"ok":false,"error":{"code":"UNAUTHENTICATED"}}');
      const invalid = await c.route(request(c.path, { ...c.data, unexpected: c.secret }, f.tokens.buyer));
      expect(invalid.status).toBe(422);
      expect(await invalid.text()).toBe('{"ok":false,"error":{"code":"VALIDATION"}}');
      const conflict = await c.route(request(c.path, { ...c.data, ...c.changed }, f.tokens.buyer));
      expect(conflict.status).toBe(409);
      expect(await conflict.text()).toBe('{"ok":false,"error":{"code":"IDEMPOTENCY_CONFLICT"}}');
    }
    const missing = await send(request("/api/messages/send", { conversation_id: randomUUID(), body: secrets[0], idempotency_key: "privacy-missing" }, f.tokens.buyer));
    expect(missing.status).toBe(404);
    expect(await missing.text()).toBe('{"ok":false,"error":{"code":"NOT_FOUND"}}');
    // Actual restricted-runtime DB failure, not a service/auth mock. Revoke
    // only this fixture login's read grant and restore it before cleanup.
    await f.db.c.query(`REVOKE SELECT ON "Session" FROM "${f.role}"`);
    try {
      for (const c of cases) {
        const unavailable = await c.route(request(c.path, c.data, f.tokens.buyer));
        expect(unavailable.status).toBe(503);
        expect(await unavailable.text()).toBe('{"ok":false,"error":{"code":"UNAVAILABLE"}}');
        for (const secret of secrets) expect(JSON.stringify([...unavailable.headers])).not.toContain(secret);
      }
    } finally { await f.db.c.query(`GRANT SELECT ON "Session" TO "${f.role}"`); }
    expect(captured).toEqual([]);
    const routeLines = [...captured];
    expect(fetch).not.toHaveBeenCalled();
    const shared: Record<string, unknown> = { body: secrets[0], reason: secrets[1], reference_text: secrets[2] };
    shared.self = shared;
    createLogger().error("auth.mutation_rejected", { request_id: { first: shared, nested: { alias: shared } } as never, outcome: "error" });
    expect(captured).toEqual(['{"level":"error","event":"auth.mutation_rejected","request_id":"[REDACTED]","outcome":"error"}']);
    evidence = { successControlLines, routeLines, errorControlLines: [...captured], outboundFetchCalls: fetch.mock.calls.length, actualDatabaseFault: "fixture Session SELECT revoked; all three routes 503 UNAVAILABLE" };
    for (const secret of secrets) expect(captured.join("\n")).not.toContain(secret);
    expect((await f.db.c.query('SELECT count(*)::int n FROM "Reference"')).rows[0].n).toBe(1);
    expect((await f.db.c.query('SELECT count(*)::int n FROM "Report"')).rows[0].n).toBe(1);
    expect((await f.db.c.query('SELECT count(*)::int n FROM "Message" WHERE kind=\'TEXT\'')).rows[0].n).toBe(1);
  } finally {
    fetch.mockRestore();
    spies.forEach((spy) => spy.mockRestore());
    if (previous === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = previous;
    for (const runtime of [messages, moderation, trust]) {
      try { await runtime.getRuntime().db.$disconnect(); } catch { /* may not initialize on failure */ }
    }
    await f.close();
  }
  process.stdout.write(`T06_CAPTURE ${JSON.stringify(evidence)}\n`);
});
