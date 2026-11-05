import "server-only";

// Missing/false/string truthy visibility is not consent. Never pass through
// unknown JSON keys, nested values or credential-backed account email.
export function publicContacts(contacts: unknown, visibility: unknown): { email?: string; phone?: string } {
  const values = contacts && typeof contacts === "object" ? contacts as Record<string, unknown> : {};
  const flags = visibility && typeof visibility === "object" ? visibility as Record<string, unknown> : {};
  const result: { email?: string; phone?: string } = {};
  for (const key of ["email", "phone"] as const) {
    if (Object.hasOwn(flags, key) && flags[key] === true && Object.hasOwn(values, key) && typeof values[key] === "string") result[key] = values[key];
  }
  return result;
}

// No application/shared/CDN cache is populated. Revocation reads the committed
// switches on EVERY request (including exports); no TTL/stale-while-revalidate.
export const SHARE_HEADERS = Object.freeze({
  "Cache-Control": "private, no-store, max-age=0", Vary: "Cookie",
  "X-Robots-Tag": "noindex, nofollow", "X-Content-Type-Options": "nosniff",
});
