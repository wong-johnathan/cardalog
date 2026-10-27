import "server-only";

// Canonical email normalization matching the database identity contract
// (migration 010: email must equal lower(email), equal btrim(email), be
// 3..320 bytes, contain no whitespace, and match ^[!-~]+@[!-~]+$).
const EMAIL_PATTERN = /^[!-~]+@[!-~]+$/;

export function normalizeEmail(input: string): string {
  return input.trim().toLowerCase();
}

export function isValidEmail(input: string): boolean {
  const length = new TextEncoder().encode(input).byteLength;
  if (length < 3 || length > 320) return false;
  if (input !== input.trim() || input !== input.toLowerCase()) return false;
  if (/\s/.test(input)) return false;
  return EMAIL_PATTERN.test(input);
}

export function normalizeAndValidateEmail(input: string): string {
  const normalized = normalizeEmail(input);
  if (!isValidEmail(normalized)) throw new Error("VALIDATION");
  return normalized;
}
