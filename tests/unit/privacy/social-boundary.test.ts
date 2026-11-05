import { describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { createLogger } from "../../../src/server/logging/logger";
import { redactSensitive, REDACTED } from "../../../src/server/privacy/redact";

const secret = {
  body: "SOCIAL_BODY_SENTINEL", reason: "SOCIAL_REPORT_SENTINEL",
  reference_text: "SOCIAL_REFERENCE_SENTINEL", email: "SOCIAL_EMAIL_SENTINEL",
  cost_cents: "SOCIAL_COST_SENTINEL",
};
function graph() {
  const shared: Record<string, unknown> = { ...secret };
  const root: Record<string, unknown> = { first: shared, nested: { alias: shared }, list: [shared] };
  root.self = root;
  shared.parent = root;
  return root;
}
function expectNoSecrets(line: string) {
  for (const value of Object.values(secret)) expect(line).not.toContain(value);
}

describe("social confidentiality on emitted JSON lines", () => {
  it("redacts the first reference, nested aliases, arrays and mutual/self cycles before serialization", () => {
    const input = graph();
    const line = JSON.stringify(redactSensitive(input));
    expectNoSecrets(line);
    expect(JSON.parse(line)).toEqual({
      first: { body: REDACTED, reason: REDACTED, reference_text: REDACTED, email: REDACTED, cost_cents: REDACTED, parent: REDACTED },
      nested: { alias: REDACTED }, list: [REDACTED], self: REDACTED,
    });
    expect(input.first).toMatchObject(secret);
    // Exercise the real default logger sink as well, not just sanitizer output.
    const capture = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      createLogger().error("auth.mutation_rejected", { request_id: input as never, outcome: "error" });
      expect(capture).toHaveBeenCalledTimes(1);
      const emitted = String(capture.mock.calls[0]![0]);
      expectNoSecrets(emitted);
      expect(JSON.parse(emitted)).toEqual({ level: "error", event: "auth.mutation_rejected", request_id: REDACTED, outcome: "error" });
    } finally { capture.mockRestore(); }
  });

  it.each(["info", "warn", "error", "debug"] as const)("%s refuses structured values in every scalar slot", (level) => {
    const lines: string[] = [];
    const logger = createLogger((_level, line) => lines.push(line));
    const shared = graph();
    logger[level]("auth.login", { request_id: shared, user_id: shared, session_id: [shared], token_id: new Error(secret.body), duration_ms: shared, outcome: shared, ...secret } as never);
    expect(lines).toHaveLength(1);
    expectNoSecrets(lines[0]!);
    expect(JSON.parse(lines[0]!)).toEqual({ level, event: "auth.login", request_id: REDACTED, user_id: REDACTED, session_id: REDACTED, token_id: REDACTED, duration_ms: REDACTED, outcome: REDACTED });
  });

  it("rejects invalid scalar types and does not execute untyped toJSON hooks", () => {
    const toJSON = vi.fn(() => secret.body);
    const lines: string[] = [];
    const logger = createLogger((_level, line) => lines.push(line));
    logger.error("auth.login", { request_id: { toJSON }, user_id: true, session_id: 4, token_id: 1n, duration_ms: Infinity, outcome: secret.reason } as never);
    expect(toJSON).not.toHaveBeenCalled();
    expect(JSON.parse(lines[0]!)).toEqual({ level: "error", event: "auth.login", request_id: REDACTED, user_id: REDACTED, session_id: REDACTED, token_id: REDACTED, duration_ms: REDACTED, outcome: REDACTED });
    expectNoSecrets(lines[0]!);
    logger.info("auth.login", { request_id: "request-1", duration_ms: 0, outcome: "ok" });
    expect(JSON.parse(lines[1]!)).toMatchObject({ request_id: "request-1", duration_ms: 0, outcome: "ok" });
  });
});
