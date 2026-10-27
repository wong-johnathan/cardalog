import { describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { redactSensitive, containsSensitiveKey, REDACTED } from "../../../src/server/privacy/redact";

describe("sensitive field redaction", () => {
  it("redacts credential/cost/contact/PII keyed fields deeply", () => {
    const input = {
      name: "Card X",
      unit_cost_cents: "100",
      proceeds_cents: "500",
      email: "a@example.com",
      contacts: { phone: "123" },
      nested: { valuation_cents: "999", safe: "ok" },
      list: [{ cost_cents: "1", label: "safe" }],
    };
    const out = redactSensitive(input);
    expect(out.unit_cost_cents).toBe(REDACTED);
    expect(out.proceeds_cents).toBe(REDACTED);
    expect(out.email).toBe(REDACTED);
    expect(out.contacts).toBe(REDACTED);
    expect(out.name).toBe("Card X");
    expect((out.nested as { valuation_cents: string }).valuation_cents).toBe(REDACTED);
    expect((out.list as { cost_cents: string; label: string }[])[0]!.cost_cents).toBe(REDACTED);
    expect((out.list as { label: string }[])[0]!.label).toBe("safe");
  });

  it("does not mutate the input", () => {
    const input = { cost_cents: "1" };
    redactSensitive(input);
    expect(input.cost_cents).toBe("1");
  });

  it("detects sensitive keys without redacting", () => {
    expect(containsSensitiveKey({ cost_cents: "1" })).toBe(true);
    expect(containsSensitiveKey({ name: "ok" })).toBe(false);
    expect(containsSensitiveKey([{ password_hash: "x" }])).toBe(true);
  });

  it("leaves primitives untouched", () => {
    expect(redactSensitive("text")).toBe("text");
    expect(redactSensitive(42)).toBe(42);
    expect(redactSensitive(null)).toBeNull();
  });
});
