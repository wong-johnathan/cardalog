import { describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { normalizeEmail, normalizeAndValidateEmail, isValidEmail } from "../../../src/server/auth/email";

describe("email normalization and validation", () => {
  it("normalizes to trimmed lowercase", () => {
    expect(normalizeEmail("  User@Example.COM  ")).toBe("user@example.com");
  });

  it("accepts canonical emails and rejects whitespace/noncanonical", () => {
    expect(isValidEmail("user@example.com")).toBe(true);
    expect(isValidEmail("User@Example.com")).toBe(false); // uppercase rejected (must pre-normalize)
    expect(isValidEmail(" user@example.com")).toBe(false); // leading space
    expect(isValidEmail("user@example.com ")).toBe(false); // trailing space
    expect(isValidEmail("user @example.com")).toBe(false); // internal space
    expect(isValidEmail("a@")).toBe(false); // too short (< 3 bytes)
    expect(isValidEmail("a@b")).toBe(true); // boundary 3 bytes
  });

  it("normalizeAndValidateEmail throws VALIDATION for malformed input", () => {
    expect(() => normalizeAndValidateEmail("Bad Email@x.com")).toThrow("VALIDATION");
    expect(normalizeAndValidateEmail("  Good@Example.COM ")).toBe("good@example.com");
  });

  it("enforces the 3..320 byte bound", () => {
    const long = `${"a".repeat(400)}@example.com`;
    expect(isValidEmail(long)).toBe(false);
  });
});
