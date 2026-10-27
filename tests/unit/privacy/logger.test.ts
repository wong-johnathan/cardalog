import { describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { createLogger } from "../../../src/server/logging/logger";

describe("redaction-safe logging (AC-060)", () => {
  it("never emits credential/cost/contact/PII values", () => {
    const lines: string[] = [];
    const logger = createLogger((_level, line) => lines.push(line));
    logger.info("checkout", {
      user_id: "u-1",
      unit_cost_cents: "123",
      proceeds_cents: "999",
      email: "a@example.com",
      safe: "ok",
    });
    expect(lines).toHaveLength(1);
    const line = lines[0]!;
    expect(line).not.toContain("123");
    expect(line).not.toContain("999");
    expect(line).not.toContain("a@example.com");
    expect(line).toContain("checkout");
    expect(line).toContain("u-1");
    expect(line).toContain("ok");
    expect(line).toContain("[REDACTED]");
  });

  it("refuses to log a whole entry that carries a sensitive key", () => {
    const lines: string[] = [];
    const logger = createLogger((_level, line) => lines.push(line));
    logger.error("leak", { password_hash: "abcdef" });
    expect(lines[0]).not.toContain("abcdef");
    expect(lines[0]).toContain("[REDACTED]");
  });

  it("emits a structured JSON line", () => {
    const lines: string[] = [];
    const logger = createLogger((level, line) => {
      expect(level).toBe("info");
      lines.push(line);
    });
    logger.info("event", { a: 1 });
    expect(JSON.parse(lines[0]!)).toMatchObject({ level: "info", event: "event", a: 1 });
  });

  it("debug is a distinct level", () => {
    const sink = vi.fn();
    createLogger(sink).debug("d", {});
    expect(sink).toHaveBeenCalledWith("debug", expect.stringContaining("d"));
  });
});
