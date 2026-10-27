import "server-only";

// Session cookie policy (ADR-004): httpOnly, Secure, SameSite=Lax. The cookie
// carries only the opaque session token; the session id and authorization live
// in the server-side Session record keyed by its hash.
export const SESSION_COOKIE_NAME = "cardalog_session";

export type CookieOptions = Readonly<{
  name?: string;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: "lax" | "strict" | "none" | "Lax" | "Strict" | "None";
  path?: string;
  maxAgeSeconds?: number;
}>;

function sameSiteValue(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1).toLowerCase();
}

export function serializeSessionCookie(token: string, options: CookieOptions = {}): string {
  const name = options.name ?? SESSION_COOKIE_NAME;
  const parts = [
    `${name}=${encodeURIComponent(token)}`,
    "Path=/",
    `SameSite=${sameSiteValue(options.sameSite ?? "lax")}`,
  ];
  if (options.httpOnly ?? true) parts.push("HttpOnly");
  if (options.secure ?? true) parts.push("Secure");
  if (options.maxAgeSeconds !== undefined) parts.push(`Max-Age=${Math.floor(options.maxAgeSeconds)}`);
  return parts.join("; ");
}

export function serializeSessionClearCookie(options: CookieOptions = {}): string {
  const name = options.name ?? SESSION_COOKIE_NAME;
  const parts = [`${name}=`, "Path=/", `SameSite=${sameSiteValue(options.sameSite ?? "lax")}`];
  if (options.httpOnly ?? true) parts.push("HttpOnly");
  if (options.secure ?? true) parts.push("Secure");
  parts.push("Max-Age=0");
  return parts.join("; ");
}

// Best-effort extraction from a Cookie header. Never trusts the value; the
// caller hashes it and validates against the Session table.
export function readSessionToken(cookieHeader: string | null | undefined, options: CookieOptions = {}): string | null {
  if (!cookieHeader) return null;
  const name = options.name ?? SESSION_COOKIE_NAME;
  for (const part of cookieHeader.split(";")) {
    const trimmed = part.trim();
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq);
    if (key === name) {
      const raw = trimmed.slice(eq + 1);
      try {
        return decodeURIComponent(raw);
      } catch {
        return null;
      }
    }
  }
  return null;
}
