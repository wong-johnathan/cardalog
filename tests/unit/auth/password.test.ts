import { describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { hashPassword, verifyPassword, isPasswordHashFormat } from "../../../src/server/auth/password";

describe("scrypt password hashing", () => {
  it("hashes and verifies a password", async () => {
    const stored = await hashPassword("correct horse battery staple");
    expect(isPasswordHashFormat(stored)).toBe(true);
    expect(stored.startsWith("scrypt$16384$8$1$")).toBe(true);
    await expect(verifyPassword("correct horse battery staple", stored)).resolves.toBe(true);
  });

  it("rejects a wrong password", async () => {
    const stored = await hashPassword("right-password-123");
    await expect(verifyPassword("wrong-password-123", stored)).resolves.toBe(false);
  });

  it("produces distinct salts per hash", async () => {
    const a = await hashPassword("same-password");
    const b = await hashPassword("same-password");
    expect(a).not.toBe(b);
    await expect(verifyPassword("same-password", a)).resolves.toBe(true);
    await expect(verifyPassword("same-password", b)).resolves.toBe(true);
  });

  it("returns false for malformed stored hashes", async () => {
    await expect(verifyPassword("x", "not-a-hash")).resolves.toBe(false);
    await expect(verifyPassword("x", "scrypt$16384$8$1$deadbeef$zz")).resolves.toBe(false);
    await expect(verifyPassword("x", "scrypt$3$8$1$deadbeef$00")).resolves.toBe(false); // N not power of two
  });
});
