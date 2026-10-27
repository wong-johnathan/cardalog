import { describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { serializeSessionCookie, serializeSessionClearCookie, readSessionToken } from "../../../src/server/auth/cookie";

describe("session cookie policy (httpOnly/Secure/SameSite=Lax)", () => {
  it("serializes a session cookie with the required attributes", () => {
    const cookie = serializeSessionCookie("opaque-token");
    expect(cookie).toContain("cardalog_session=opaque-token");
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("Secure");
    expect(cookie).toContain("SameSite=Lax");
    expect(cookie).toContain("Path=/");
  });

  it("clear cookie carries Max-Age=0", () => {
    const cookie = serializeSessionClearCookie();
    expect(cookie).toContain("Max-Age=0");
    expect(cookie).toContain("HttpOnly");
  });

  it("reads a token back from a Cookie header and ignores unknown names", () => {
    expect(readSessionToken("a=1; cardalog_session=abc%20def; b=2")).toBe("abc def");
    expect(readSessionToken("other=1")).toBeNull();
    expect(readSessionToken(null)).toBeNull();
  });
});
