import "server-only";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

// Opaque bearer token generation and hashing. The client holds the raw token;
// the database stores only the SHA-256 digest, so a leaked session/auth table
// never discloses reusable credentials.
export function generateOpaqueToken(bytes = 32): string {
  return randomBytes(bytes).toString("hex");
}

export function hashOpaqueToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function constantTimeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}
