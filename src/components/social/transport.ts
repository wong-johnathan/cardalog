// Browser-only transport. Validate both response shapes and actor-scoped
// projections; never log server bodies, cookies or confidential form input.
import { z } from "zod";

const safeCodes = new Set(["VALIDATION", "UNAUTHENTICATED", "FORBIDDEN", "NOT_FOUND", "CONFLICT",
  "IDEMPOTENCY_CONFLICT", "UNAVAILABLE", "UNKNOWN_COMMIT", "RATE_LIMITED", "VERIFICATION_REQUIRED"]);

export class SocialRequestError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "SocialRequestError";
  }
}

export function readCsrfCookie(cookie: string): string | null {
  for (const part of cookie.split(";")) {
    const trimmed = part.trim();
    const eq = trimmed.indexOf("=");
    if (eq !== -1 && trimmed.slice(0, eq) === "cardalog_csrf") {
      try { return decodeURIComponent(trimmed.slice(eq + 1)) || null; }
      catch { return null; }
    }
  }
  return null;
}

async function csrfHeader(): Promise<Record<string, string>> {
  let token = readCsrfCookie(document.cookie);
  if (!token) {
    await fetch("/api/auth/session", { credentials: "same-origin", cache: "no-store" });
    token = readCsrfCookie(document.cookie);
  }
  if (!token) throw new SocialRequestError("FORBIDDEN");
  return { "X-CSRF-Token": token };
}

const EnvelopeSchema = z.object({ ok: z.boolean(), data: z.unknown().optional(),
  error: z.object({ code: z.string() }).optional() });

export async function readSocial<T>(path: string, schema: z.ZodType<T>, init: RequestInit = {}): Promise<T> {
  try {
    const headers = new Headers(init.headers);
    headers.set("Accept", "application/json");
    const response = await fetch(path, { ...init, cache: "no-store", credentials: "same-origin", headers });
    if (response.status === 401 && typeof window !== "undefined") window.dispatchEvent(new Event("cardalog-auth-changed"));
    const envelope = EnvelopeSchema.safeParse(await response.json());
    if (!envelope.success) throw new SocialRequestError("UNAVAILABLE");
    const { ok, data, error } = envelope.data;
    if (!response.ok || !ok) {
      throw new SocialRequestError(error && safeCodes.has(error.code) ? error.code : "UNAVAILABLE");
    }
    const parsed = schema.safeParse(data);
    if (!parsed.success) throw new SocialRequestError("UNAVAILABLE");
    return parsed.data;
  } catch (error) {
    if (error instanceof SocialRequestError) throw error;
    throw new SocialRequestError("UNAVAILABLE");
  }
}

export async function writeSocial<T>(
  path: string, input: unknown, schema: z.ZodType<T>, options: { method?: "POST" | "PUT"; csrf?: boolean } = {},
): Promise<T> {
  return readSocial(path, schema, {
    method: options.method ?? "POST", body: JSON.stringify(input),
    headers: { "Content-Type": "application/json", ...(options.csrf ? await csrfHeader() : {}) },
  });
}

export type PendingAttempt = { identity: string; key: string };
export function mutationAttempt(previous: PendingAttempt | null, action: string, payload: unknown, newKey = () => crypto.randomUUID()): PendingAttempt {
  const identity = JSON.stringify([action, payload]);
  return previous?.identity === identity ? previous : { identity, key: newKey() };
}

export function errorMessage(error: unknown): string {
  if (!(error instanceof SocialRequestError)) return "The service could not confirm your request. Refresh the view before retrying.";
  switch (error.code) {
    case "UNAUTHENTICATED": return "Your session may have expired. Sign in again and review your action; nothing is replayed automatically.";
    case "FORBIDDEN": return "The service did not authorize this request. Check your account access and refresh before trying again.";
    case "VERIFICATION_REQUIRED": return "Verify your email before enabling sharing.";
    case "NOT_FOUND": return "This item is no longer available to you.";
    case "VALIDATION": return "Check the details entered and try again.";
    case "RATE_LIMITED": return "Too many requests. Wait before trying again.";
    default: return "The service could not confirm your request. Refresh the view before retrying.";
  }
}
