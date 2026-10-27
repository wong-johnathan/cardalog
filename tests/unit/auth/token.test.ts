import { describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { generateOpaqueToken, hashOpaqueToken, constantTimeEqual } from "../../../src/server/auth/token";

describe("opaque token generation and hashing", () => {
  it("generates random hex tokens of the requested length", () => {
    const token = generateOpaqueToken();
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    const short = generateOpaqueToken(16);
    expect(short).toMatch(/^[0-9a-f]{32}$/);
  });

  it("tokens are unique and hash to a 64-char digest", () => {
    const a = generateOpaqueToken();
    const b = generateOpaqueToken();
    expect(a).not.toBe(b);
    expect(hashOpaqueToken(a)).toMatch(/^[0-9a-f]{64}$/);
    expect(hashOpaqueToken(a)).toBe(hashOpaqueToken(a));
    expect(hashOpaqueToken(a)).not.toBe(hashOpaqueToken(b));
  });

  it("constantTimeEqual compares exactly", () => {
    expect(constantTimeEqual("abc", "abc")).toBe(true);
    expect(constantTimeEqual("abc", "abd")).toBe(false);
    expect(constantTimeEqual("abc", "abcd")).toBe(false);
  });
});
