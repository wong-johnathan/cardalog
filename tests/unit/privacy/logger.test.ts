import { describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { createLogger } from "../../../src/server/logging/logger";

describe("redaction-safe logging (AC-060)", () => {
  it("emits allowlisted event + fields and drops unknown/sensitive fields", () => {
    const lines: string[] = [];
    const logger = createLogger((_level, line) => lines.push(line));
    logger.info("auth.login", {
      user_id: "u-1",
      // These are NOT part of the allowlist and must be dropped, never emitted:
      unit_cost_cents: "123",
      proceeds_cents: "999",
      email: "a@example.com",
    } as never);
    expect(lines).toHaveLength(1);
    const line = lines[0]!;
    expect(line).not.toContain("123");
    expect(line).not.toContain("999");
    expect(line).not.toContain("a@example.com");
    expect(line).toContain("auth.login");
    expect(line).toContain("u-1");
  });

  it("cannot accept raw body/payload/cookie/authorization/header fields", () => {
    const lines: string[] = [];
    const logger = createLogger((_level, line) => lines.push(line));
    logger.error("auth.login", {
      body: "RAW_EMAIL_BODY_MARKER",
      payload: "RAW_PAYLOAD_MARKER",
      cookie: "COOKIE_MARKER",
      authorization: "Bearer BEARER_MARKER",
      headers: { "x-api-key": "SECRET" },
      user_id: "u-1",
    } as never);
    const line = lines[0]!;
    expect(line).not.toContain("RAW_EMAIL_BODY_MARKER");
    expect(line).not.toContain("RAW_PAYLOAD_MARKER");
    expect(line).not.toContain("COOKIE_MARKER");
    expect(line).not.toContain("BEARER_MARKER");
    expect(line).not.toContain("SECRET");
    expect(line).toContain("u-1");
  });

  it("redacts a free-form event string instead of emitting it", () => {
    const lines: string[] = [];
    const logger = createLogger((_level, line) => lines.push(line));
    (logger.info as (event: string, fields?: object) => void)("TOKEN_IN_EVENT_MARKER", {});
    const line = lines[0]!;
    expect(line).not.toContain("TOKEN_IN_EVENT_MARKER");
    expect(line).toContain("[REDACTED]");
  });

  it("refuses to log a whole entry that carries a sensitive key in a field value", () => {
    const lines: string[] = [];
    const logger = createLogger((_level, line) => lines.push(line));
    const shared = { password_hash: "abcdef" };
    const cyclic = { shared, self: null as unknown };
    cyclic.self = cyclic;
    logger.error("auth.login", { user_id: cyclic as never } as never);
    expect(lines[0]).not.toContain("abcdef");
    expect(lines[0]).toContain("[REDACTED]");
  });

  it("emits a structured JSON line with level + event", () => {
    const lines: string[] = [];
    const logger = createLogger((level, line) => {
      expect(level).toBe("info");
      lines.push(line);
    });
    logger.info("auth.session_resolve", { user_id: "u-1", outcome: "ok" });
    expect(JSON.parse(lines[0]!)).toMatchObject({ level: "info", event: "auth.session_resolve", user_id: "u-1", outcome: "ok" });
  });

  it("debug is a distinct level", () => {
    const sink = vi.fn();
    createLogger(sink).debug("auth.logout", {});
    expect(sink).toHaveBeenCalledWith("debug", expect.stringContaining("auth.logout"));
  });
});
