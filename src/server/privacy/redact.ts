import "server-only";

// Field-level redaction for serialized payloads, error bodies and logs
// (AC-059/060). Owner finance, contact and credential material must never
// reach public/shared/buyer/operator/export/log/AI surfaces. Redaction is a
// defense-in-depth projection boundary, NOT a substitute for object-level
// authorization: authorize first, then redact anything the actor may not see.

const SENSITIVE_KEY_HINTS = [
  "password",
  "token",
  "secret",
  "credential",
  "cost",
  "cents",
  "proceeds",
  "profit",
  "gross",
  "valuation",
  "email",
  "phone",
  "contact",
  "history",
  "pii",
  "payload",
  "cookie",
  "authorization",
  "bearer",
  "header",
  "body",
  "reason",
  "reference_text",
] as const;

export const REDACTED = "[REDACTED]";

function isSensitiveKey(key: string): boolean {
  const lower = key.toLowerCase();
  return SENSITIVE_KEY_HINTS.some((hint) => lower.includes(hint));
}

// Deep redaction of object/array payloads by key hint. Never mutates input.
// Aliases and cycles redact to the marker rather than returning the original
// object, so a repeated reference can never smuggle the unsanitized value out.
export function redactSensitive<T>(value: T): T {
  return redact(value, new Set());
}

function redact<T>(value: T, seen: Set<object>): T {
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value as object)) return REDACTED as unknown as T;
  seen.add(value as object);
  if (Array.isArray(value)) {
    return value.map((item) => redact(item, seen)) as unknown as T;
  }
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    out[key] = isSensitiveKey(key) ? REDACTED : redact(item, seen);
  }
  return out as unknown as T;
}

// Returns true when a key would be redacted — used to refuse logging a whole
// entry rather than silently logging redacted fragments.
export function containsSensitiveKey(value: unknown): boolean {
  if (value === null || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some(containsSensitiveKey);
  return Object.keys(value as Record<string, unknown>).some(isSensitiveKey);
}
