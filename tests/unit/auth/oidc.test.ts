import { describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import {
  generateOidcState,
  buildAuthorizationUrl,
  validateOidcState,
  exchangeAuthorizationCodeStub,
  isOidcConfigured,
} from "../../../src/server/auth/oidc";

describe("Google OIDC protocol stub (local, no network)", () => {
  it("generates unique state values for CSRF protection", () => {
    const a = generateOidcState();
    const b = generateOidcState();
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(a).not.toBe(b);
  });

  it("builds the provider authorization URL with state/scope", () => {
    const url = buildAuthorizationUrl(
      { clientId: "cid", redirectUri: "https://example.invalid/callback", clientSecret: "s" },
      "state-123",
    );
    expect(url).toContain("response_type=code");
    expect(url).toContain("scope=openid+email+profile");
    expect(url).toContain("state=state-123");
    expect(url).toContain("client_id=cid");
  });

  it("validates state with constant-time comparison", () => {
    expect(validateOidcState("abc", "abc")).toBe(true);
    expect(validateOidcState("abc", "abd")).toBe(false);
  });

  it("exchange stub is clearly labelled and performs no network", () => {
    const result = exchangeAuthorizationCodeStub();
    expect(result.status).toBe("STUB_NO_NETWORK");
    expect(result.reason).toContain("BLOCKED");
  });

  it("reports configuration presence", () => {
    expect(isOidcConfigured({ clientId: "a", clientSecret: "b", redirectUri: "c" })).toBe(true);
    expect(isOidcConfigured({})).toBe(false);
    expect(isOidcConfigured({ clientId: "a" })).toBe(false);
  });
});
