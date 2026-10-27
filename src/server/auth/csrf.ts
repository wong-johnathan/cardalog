import "server-only";
import { randomBytes, timingSafeEqual } from "node:crypto";

// Double-submit CSRF token for credential mutations (TECHNICAL_DESIGN §8:
// "credential flows use CSRF tokens"). The token lives in a readable
// (non-HttpOnly) SameSite=Lax Secure cookie and must be echoed back in a custom
// header. A cross-site attacker cannot read the cookie nor send a custom header
// without a CORS preflight, so a matching pair proves the request origin is the
// site itself. Validated in constant time; the opaque session token is a
// separate httpOnly cookie and never participates here.

export const CSRF_COOKIE_NAME = "cardalog_csrf";
export const CSRF_HEADER_NAME = "X-CSRF-Token";
export const CSRF_COOKIE_MAX_AGE_SECONDS = 60 * 60 * 24; // 1 day

export function generateCsrfToken(): string {
  return randomBytes(32).toString("hex");
}

export function serializeCsrfCookie(token: string): string {
  // Deliberately NOT HttpOnly: the browser JS reads this cookie to echo it in
  // the CSRF header on the next mutating request.
  return [
    `${CSRF_COOKIE_NAME}=${encodeURIComponent(token)}`,
    "Path=/",
    "SameSite=Lax",
    "Secure",
    `Max-Age=${CSRF_COOKIE_MAX_AGE_SECONDS}`,
  ].join("; ");
}

export function serializeCsrfClearCookie(): string {
  return [`${CSRF_COOKIE_NAME}=`, "Path=/", "SameSite=Lax", "Secure", "Max-Age=0"].join("; ");
}

// Best-effort extraction from a Cookie header; never trusts the value, only
// compares it against the request header below.
export function readCsrfToken(cookieHeader: string | null | undefined): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
    const trimmed = part.trim();
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    if (trimmed.slice(0, eq) === CSRF_COOKIE_NAME) {
      try {
        return decodeURIComponent(trimmed.slice(eq + 1));
      } catch {
        return null;
      }
    }
  }
  return null;
}

export function csrfTokenValid(cookieToken: string | null, headerToken: string | null): boolean {
  if (!cookieToken || !headerToken) return false;
  const a = Buffer.from(cookieToken, "utf8");
  const b = Buffer.from(headerToken, "utf8");
  if (a.length === 0 || a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}
