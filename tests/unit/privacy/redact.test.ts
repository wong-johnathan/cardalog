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

  it("redacts raw payload/cookie/authorization/header keyed fields", () => {
    const input = {
      payload: "RAW_PAYLOAD_MARKER",
      body: "RAW_EMAIL_BODY_MARKER",
      cookie: "COOKIE_MARKER",
      authorization: "Bearer BEARER_MARKER",
      headers: { "x-api-key": "SECRET" },
      safe: "ok",
    };
    const out = redactSensitive(input) as Record<string, unknown>;
    expect(out.payload).toBe(REDACTED);
    expect(out.cookie).toBe(REDACTED);
    expect(out.authorization).toBe(REDACTED);
    expect(out.headers).toBe(REDACTED);
    expect(out.safe).toBe("ok");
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
    expect(containsSensitiveKey({ authorization: "x" })).toBe(true);
  });

  it("leaves primitives untouched", () => {
    expect(redactSensitive("text")).toBe("text");
    expect(redactSensitive(42)).toBe(42);
    expect(redactSensitive(null)).toBeNull();
  });

  it("redacts a repeated reference instead of returning the unsanitized object", () => {
    const shared = { password: "REPEATED_PASSWORD_MARKER" };
    const input = { first: shared, second: shared };
    const out = redactSensitive(input) as { first: unknown; second: unknown };
    expect(out.first).toEqual({ password: REDACTED });
    // The second reference must NOT leak the original shared object.
    expect(JSON.stringify(out.second)).not.toContain("REPEATED_PASSWORD_MARKER");
    expect(out.second).toBe(REDACTED);
  });

  it("redacts a cycle without infinite recursion or leaking", () => {
    const node: Record<string, unknown> = { name: "n", token: "SECRET_TOKEN" };
    node.self = node;
    const out = redactSensitive(node) as Record<string, unknown>;
    expect(out.name).toBe("n");
    expect(out.token).toBe(REDACTED);
    expect(out.self).toBe(REDACTED);
  });
});
