import "server-only";
import { randomBytes, scrypt, timingSafeEqual, type ScryptOptions } from "node:crypto";

// Self-contained scrypt password hashing. Parameters are pinned and persisted
// per-hash so future cost upgrades remain backward-compatible without a global
// secret. Format: scrypt$N$r$p$<salt-hex>$<derived-hex>.
const KEY_LENGTH = 64;
const DEFAULT_COST = { N: 16384, r: 8, p: 1 } as const;

export type ScryptCost = Readonly<{ N: number; r: number; p: number }>;

function scryptAsync(password: string, salt: string, keylen: number, options: ScryptOptions): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, keylen, options, (error, derivedKey) => {
      if (error) reject(error);
      else resolve(derivedKey);
    });
  });
}

export async function hashPassword(password: string, cost: ScryptCost = DEFAULT_COST): Promise<string> {
  assertValidCost(cost);
  const salt = randomBytes(16).toString("hex");
  const derived = await scryptAsync(password, salt, KEY_LENGTH, cost);
  return `scrypt$${cost.N}$${cost.r}$${cost.p}$${salt}$${derived.toString("hex")}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const [, nStr, rStr, pStr, salt, hashHex] = parts as [string, string, string, string, string, string];
  const cost = { N: Number(nStr), r: Number(rStr), p: Number(pStr) };
  if (!isValidCostNumbers(cost)) return false;
  const expected = Buffer.from(hashHex, "hex");
  if (expected.length !== KEY_LENGTH || !/^[0-9a-f]+$/.test(hashHex)) return false;
  let derived: Buffer;
  try {
    derived = await scryptAsync(password, salt, KEY_LENGTH, cost);
  } catch {
    return false;
  }
  return timingSafeEqual(derived, expected);
}

export function isPasswordHashFormat(stored: string): boolean {
  return typeof stored === "string" && stored.startsWith("scrypt$");
}

function isValidCostNumbers(cost: ScryptCost): boolean {
  return (
    Number.isInteger(cost.N) &&
    Number.isInteger(cost.r) &&
    Number.isInteger(cost.p) &&
    cost.N > 0 &&
    cost.r > 0 &&
    cost.p > 0 &&
    // scrypt requires N to be a power of two; 128*N*r must stay within maxmem.
    (cost.N & (cost.N - 1)) === 0 &&
    128 * cost.N * cost.r <= 64 * 1024 * 1024
  );
}

function assertValidCost(cost: ScryptCost): void {
  if (!isValidCostNumbers(cost)) throw new Error("INVALID_SCRYPT_COST");
}
