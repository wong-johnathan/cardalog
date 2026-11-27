import "server-only";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  PasswordLoginRequestSchema,
  PasswordRegisterRequestSchema,
  PasswordResetRequestSchema,
  PasswordResetConfirmSchema,
  PasswordChangeRequestSchema,
  VerifyEmailRequestSchema,
  PreferencesUpdateSchema,
} from "../../contracts/auth";
import { AuthService } from "./service";
import { AuthError } from "./errors";
import { googleAuthEnabled } from "./config";
import { allowPocAuthAttempt } from "./rate-limit";
import { AuthorizationDenied } from "./authorize";
import { REGISTRATION_COMMAND } from "./registration";
import { SESSION_COOKIE_NAME, serializeSessionCookie, serializeSessionClearCookie, readSessionToken } from "./cookie";
import {
  CSRF_HEADER_NAME,
  generateCsrfToken,
  serializeCsrfCookie,
  readCsrfToken,
  csrfTokenValid,
} from "./csrf";
import { PRIVATE_NO_STORE } from "../privacy/cache";
import type { AuthenticatedSubject } from "./session";

// Route-handler core logic, separated from Next's request/response types so it
// is directly testable (direct handler bypass) without a running server. The
// app/api/** route files are thin adapters over these functions.

export type HandlerResponse = Readonly<{
  status: number;
  headers: Readonly<Record<string, string>>;
  body: unknown;
  setCookies: readonly string[];
}>;

export type HandlerContext = Readonly<{
  service: AuthService;
  requestId?: string;
  cookieHeader?: string | null;
  // Same-origin / CSRF inputs (mutations only). ownOrigin is the request's own
  // origin (scheme://host from the request URL); origin/secFetchSite are the
  // corresponding request headers.
  ownOrigin?: string | null;
  origin?: string | null;
  secFetchSite?: string | null;
  contentType?: string | null;
  csrfHeader?: string | null;
}>;

function ok(status: number, body: unknown, extraHeaders: Readonly<Record<string, string>> = {}, setCookies: readonly string[] = []): HandlerResponse {
  return { status, headers: { ...PRIVATE_NO_STORE, ...extraHeaders }, body, setCookies };
}

function errorResponse(status: number, code: string, requestId: string): HandlerResponse {
  return ok(status, { ok: false, error: { code, request_id: requestId } });
}

function parse<T>(raw: unknown, schema: z.ZodType<T>, requestId: string): { ok: true; value: T } | { ok: false; response: HandlerResponse } {
  const result = schema.safeParse(raw);
  if (!result.success) return { ok: false, response: errorResponse(422, "VALIDATION", requestId) };
  return { ok: true, value: result.data };
}

function sessionCookie(token: string): string {
  return serializeSessionCookie(token);
}

function clearCookie(): string {
  return serializeSessionClearCookie();
}

// Same-origin gate (TECHNICAL_DESIGN §8): a mutating request must carry an
// Origin header equal to the request's own origin and must not be cross-site.
// Missing/null Origin (sandboxed/non-HTTP contexts) fails closed.
function originAllowed(ctx: HandlerContext): boolean {
  const origin = ctx.origin;
  if (!origin || origin === "null") return false;
  if (ctx.secFetchSite === "cross-site") return false;
  if (!ctx.ownOrigin) return false;
  return origin === ctx.ownOrigin;
}

function isJsonContentType(ctx: HandlerContext): boolean {
  return ((ctx.contentType ?? "").split(";")[0] ?? "").trim().toLowerCase() === "application/json";
}

// Returns a 403 response when the mutation fails the origin + CSRF gate, else
// null. Applied to every mutating adapter (B2V-04).
function mutationGuard(ctx: HandlerContext, requestId: string, credentialBudget = true): HandlerResponse | null {
  if (!originAllowed(ctx)) return errorResponse(403, "FORBIDDEN", requestId);
  if (!csrfTokenValid(readCsrfToken(ctx.cookieHeader), ctx.csrfHeader ?? null)) return errorResponse(403, "FORBIDDEN", requestId);
  if (credentialBudget && !allowPocAuthAttempt()) return errorResponse(429, "RATE_LIMITED", requestId);
  return null;
}

// Resolve the authenticated subject (with session id + server-derived flags).
export async function resolveAuthenticatedSubject(ctx: HandlerContext): Promise<AuthenticatedSubject | null> {
  const token = readSessionToken(ctx.cookieHeader ?? null);
  if (!token) return null;
  return ctx.service.resolveSubject(token);
}

export async function handleSession(ctx: HandlerContext): Promise<HandlerResponse> {
  const token = readSessionToken(ctx.cookieHeader ?? null);
  const status = await ctx.service.session(token);
  // Prime the readable CSRF cookie so the browser can echo it on the next
  // mutating request (double-submit pattern).
  return ok(200, { ok: true, data: status }, {}, [serializeCsrfCookie(generateCsrfToken())]);
}

export async function handlePasswordRegister(ctx: HandlerContext, rawBody: unknown): Promise<HandlerResponse> {
  const requestId = ctx.requestId ?? randomUUID();
  // Disabled precedence (B2V-06): 403 before any payload/auth work.
  if (!ctx.service.passwordEnabled()) return errorResponse(403, "FORBIDDEN", requestId);
  const guard = mutationGuard(ctx, requestId);
  if (guard) return guard;
  if (!isJsonContentType(ctx)) return errorResponse(422, "VALIDATION", requestId);
  const parsed = parse(rawBody, PasswordRegisterRequestSchema, requestId);
  if (!parsed.ok) return parsed.response;
  const b = parsed.value;
  try {
    const result = await ctx.service.register(
      { provider: "password", email: b.email, password: b.password, display_name: b.display_name },
      { command: REGISTRATION_COMMAND, idempotencyKey: randomUUID() },
    );
    return ok(201, { ok: true, data: { user: { id: result.user_id } } }, {}, [sessionCookie(result.session_token), serializeCsrfCookie(generateCsrfToken())]);
  } catch (err) {
    return mapAuthError(err, requestId);
  }
}

export async function handlePasswordLogin(ctx: HandlerContext, rawBody: unknown): Promise<HandlerResponse> {
  const requestId = ctx.requestId ?? randomUUID();
  if (!ctx.service.passwordEnabled()) return errorResponse(403, "FORBIDDEN", requestId);
  const guard = mutationGuard(ctx, requestId);
  if (guard) return guard;
  if (!isJsonContentType(ctx)) return errorResponse(422, "VALIDATION", requestId);
  const parsed = parse(rawBody, PasswordLoginRequestSchema, requestId);
  if (!parsed.ok) return parsed.response;
  try {
    const result = await ctx.service.login(parsed.value.email, parsed.value.password);
    return ok(200, { ok: true, data: { user: { id: result.user_id } } }, {}, [sessionCookie(result.session_token), serializeCsrfCookie(generateCsrfToken())]);
  } catch (err) {
    return mapAuthError(err, requestId);
  }
}

export async function handlePasswordResetRequest(ctx: HandlerContext, rawBody: unknown): Promise<HandlerResponse> {
  const requestId = ctx.requestId ?? randomUUID();
  if (!ctx.service.passwordEnabled()) return errorResponse(403, "FORBIDDEN", requestId);
  const guard = mutationGuard(ctx, requestId);
  if (guard) return guard;
  if (!isJsonContentType(ctx)) return errorResponse(422, "VALIDATION", requestId);
  const parsed = parse(rawBody, PasswordResetRequestSchema, requestId);
  if (!parsed.ok) return parsed.response;
  try {
    await ctx.service.resetRequest(parsed.value.email);
    return ok(200, { ok: true, data: { accepted: true } });
  } catch (err) {
    return mapAuthError(err, requestId);
  }
}

export async function handlePasswordResetConfirm(ctx: HandlerContext, rawBody: unknown): Promise<HandlerResponse> {
  const requestId = ctx.requestId ?? randomUUID();
  if (!ctx.service.passwordEnabled()) return errorResponse(403, "FORBIDDEN", requestId);
  const guard = mutationGuard(ctx, requestId);
  if (guard) return guard;
  if (!isJsonContentType(ctx)) return errorResponse(422, "VALIDATION", requestId);
  const parsed = parse(rawBody, PasswordResetConfirmSchema, requestId);
  if (!parsed.ok) return parsed.response;
  try {
    await ctx.service.resetConfirm(parsed.value.token, parsed.value.new_password);
    return ok(200, { ok: true, data: { reset: true } });
  } catch (err) {
    return mapAuthError(err, requestId);
  }
}

export async function handlePasswordChange(ctx: HandlerContext, rawBody: unknown): Promise<HandlerResponse> {
  const requestId = ctx.requestId ?? randomUUID();
  if (!ctx.service.passwordEnabled()) return errorResponse(403, "FORBIDDEN", requestId);
  const guard = mutationGuard(ctx, requestId);
  if (guard) return guard;
  const actor = await resolveAuthenticatedSubject(ctx);
  if (!actor) return errorResponse(401, "UNAUTHENTICATED", requestId);
  if (!isJsonContentType(ctx)) return errorResponse(422, "VALIDATION", requestId);
  const parsed = parse(rawBody, PasswordChangeRequestSchema, requestId);
  if (!parsed.ok) return parsed.response;
  try {
    await ctx.service.changePassword(actor, parsed.value.current_password, parsed.value.new_password);
    return ok(200, { ok: true, data: { changed: true } });
  } catch (err) {
    return mapAuthError(err, requestId);
  }
}

export async function handleVerifyEmail(ctx: HandlerContext, rawBody: unknown): Promise<HandlerResponse> {
  const requestId = ctx.requestId ?? randomUUID();
  if (!ctx.service.passwordEnabled()) return errorResponse(403, "FORBIDDEN", requestId);
  const guard = mutationGuard(ctx, requestId);
  if (guard) return guard;
  if (!isJsonContentType(ctx)) return errorResponse(422, "VALIDATION", requestId);
  const parsed = parse(rawBody, VerifyEmailRequestSchema, requestId);
  if (!parsed.ok) return parsed.response;
  try {
    const result = await ctx.service.verifyEmail(parsed.value.token);
    return ok(200, { ok: true, data: result });
  } catch (err) {
    return mapAuthError(err, requestId);
  }
}

export async function handleLogout(ctx: HandlerContext): Promise<HandlerResponse> {
  const requestId = ctx.requestId ?? randomUUID();
  // Anonymous credential traffic must never prevent session revocation.
  const guard = mutationGuard(ctx, requestId, false);
  if (guard) return guard;
  const token = readSessionToken(ctx.cookieHeader ?? null);
  if (token) await ctx.service.logout(token);
  return ok(200, { ok: true, data: { signed_out: true } }, {}, [clearCookie()]);
}

export async function handleGoogleStart(): Promise<HandlerResponse> {
  if (!googleAuthEnabled()) return errorResponse(403, "FORBIDDEN", randomUUID());
  // Local protocol stub only. No network, no live OAuth. Actual Google smoke
  // remains BLOCKED without an authorized client/environment.
  return ok(
    200,
    {
      ok: true,
      data: {
        status: "NOT_CONFIGURED",
        note: "Local OIDC protocol stub; live Google authorization is BLOCKED without an authorized client/environment.",
      },
    },
    {},
    [],
  );
}

export async function handleGoogleCallback(): Promise<HandlerResponse> {
  if (!googleAuthEnabled()) return errorResponse(403, "FORBIDDEN", randomUUID());
  return ok(
    200,
    {
      ok: true,
      data: {
        status: "STUB_NO_NETWORK",
        note: "Local OIDC protocol stub; live Google token exchange is BLOCKED without an authorized client/environment.",
      },
    },
    {},
    [],
  );
}

export async function handlePreferencesGet(ctx: HandlerContext): Promise<HandlerResponse> {
  const requestId = ctx.requestId ?? randomUUID();
  const actor = await resolveAuthenticatedSubject(ctx);
  if (!actor) return errorResponse(401, "UNAUTHENTICATED", requestId);
  const preferences = await ctx.service.getPreferences(actor.user_id);
  return ok(200, { ok: true, data: preferences });
}

export async function handlePreferencesUpdate(ctx: HandlerContext, rawBody: unknown): Promise<HandlerResponse> {
  const requestId = ctx.requestId ?? randomUUID();
  const guard = mutationGuard(ctx, requestId);
  if (guard) return guard;
  const actor = await resolveAuthenticatedSubject(ctx);
  if (!actor) return errorResponse(401, "UNAUTHENTICATED", requestId);
  if (!isJsonContentType(ctx)) return errorResponse(422, "VALIDATION", requestId);
  const parsed = parse(rawBody, PreferencesUpdateSchema, requestId);
  if (!parsed.ok) return parsed.response;
  try {
    const preferences = await ctx.service.updatePreferences(actor, parsed.value);
    return ok(200, { ok: true, data: preferences });
  } catch (err) {
    return mapAuthError(err, requestId);
  }
}

function mapAuthError(err: unknown, requestId: string): HandlerResponse {
  if (err instanceof AuthError) return errorResponse(err.status, err.code, requestId);
  if (err instanceof AuthorizationDenied) return errorResponse(403, err.code, requestId);
  if (err instanceof z.ZodError) return errorResponse(422, "VALIDATION", requestId);
  if (err instanceof Error && err.message === "VALIDATION") return errorResponse(422, "VALIDATION", requestId);
  return errorResponse(500, "UNAVAILABLE", requestId);
}

export const SESSION_COOKIE = SESSION_COOKIE_NAME;
export const CSRF_HEADER = CSRF_HEADER_NAME;
