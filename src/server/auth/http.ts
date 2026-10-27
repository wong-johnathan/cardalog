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
import { REGISTRATION_COMMAND } from "./registration";
import { SESSION_COOKIE_NAME, serializeSessionCookie, serializeSessionClearCookie, readSessionToken } from "./cookie";
import { PRIVATE_NO_STORE } from "../privacy/cache";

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

// Resolve the authenticated actor id from the request cookie (or null).
export async function resolveActorUserId(ctx: HandlerContext): Promise<string | null> {
  const token = readSessionToken(ctx.cookieHeader ?? null);
  if (!token) return null;
  const status = await ctx.service.session(token);
  return status.authenticated ? status.user.id : null;
}

export async function handleSession(ctx: HandlerContext): Promise<HandlerResponse> {
  const token = readSessionToken(ctx.cookieHeader ?? null);
  const status = await ctx.service.session(token);
  return ok(200, { ok: true, data: status });
}

export async function handlePasswordRegister(ctx: HandlerContext, rawBody: unknown): Promise<HandlerResponse> {
  const requestId = ctx.requestId ?? randomUUID();
  const parsed = parse(rawBody, PasswordRegisterRequestSchema, requestId);
  if (!parsed.ok) return parsed.response;
  const b = parsed.value;
  try {
    const result = await ctx.service.register(
      { provider: "password", email: b.email, password: b.password, display_name: b.display_name },
      { command: REGISTRATION_COMMAND, idempotencyKey: randomUUID() },
    );
    return ok(201, { ok: true, data: { user: { id: result.user_id } } }, {}, [sessionCookie(result.session_token)]);
  } catch (err) {
    return mapAuthError(err, requestId);
  }
}

export async function handlePasswordLogin(ctx: HandlerContext, rawBody: unknown): Promise<HandlerResponse> {
  const requestId = ctx.requestId ?? randomUUID();
  const parsed = parse(rawBody, PasswordLoginRequestSchema, requestId);
  if (!parsed.ok) return parsed.response;
  try {
    const result = await ctx.service.login(parsed.value.email, parsed.value.password);
    return ok(200, { ok: true, data: { user: { id: result.user_id } } }, {}, [sessionCookie(result.session_token)]);
  } catch (err) {
    return mapAuthError(err, requestId);
  }
}

export async function handlePasswordResetRequest(ctx: HandlerContext, rawBody: unknown): Promise<HandlerResponse> {
  const requestId = ctx.requestId ?? randomUUID();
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
  const parsed = parse(rawBody, PasswordResetConfirmSchema, requestId);
  if (!parsed.ok) return parsed.response;
  try {
    await ctx.service.resetConfirm(parsed.value.token, parsed.value.new_password);
    return ok(200, { ok: true, data: { reset: true } });
  } catch (err) {
    return mapAuthError(err, requestId);
  }
}

export async function handlePasswordChange(ctx: HandlerContext, rawBody: unknown, actorUserId: string | null): Promise<HandlerResponse> {
  const requestId = ctx.requestId ?? randomUUID();
  if (!actorUserId) return errorResponse(401, "UNAUTHENTICATED", requestId);
  const parsed = parse(rawBody, PasswordChangeRequestSchema, requestId);
  if (!parsed.ok) return parsed.response;
  try {
    await ctx.service.changePassword(actorUserId, parsed.value.current_password, parsed.value.new_password);
    return ok(200, { ok: true, data: { changed: true } });
  } catch (err) {
    return mapAuthError(err, requestId);
  }
}

export async function handleVerifyEmail(ctx: HandlerContext, rawBody: unknown): Promise<HandlerResponse> {
  const requestId = ctx.requestId ?? randomUUID();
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
  const token = readSessionToken(ctx.cookieHeader ?? null);
  if (token) await ctx.service.logout(token);
  return ok(200, { ok: true, data: { signed_out: true } }, {}, [clearCookie()]);
}

export async function handleGoogleStart(): Promise<HandlerResponse> {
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

export async function handlePreferencesGet(ctx: HandlerContext, actorUserId: string | null): Promise<HandlerResponse> {
  const requestId = ctx.requestId ?? randomUUID();
  if (!actorUserId) return errorResponse(401, "UNAUTHENTICATED", requestId);
  const preferences = await ctx.service.getPreferences(actorUserId);
  return ok(200, { ok: true, data: preferences });
}

export async function handlePreferencesUpdate(ctx: HandlerContext, actorUserId: string | null, rawBody: unknown): Promise<HandlerResponse> {
  const requestId = ctx.requestId ?? randomUUID();
  if (!actorUserId) return errorResponse(401, "UNAUTHENTICATED", requestId);
  const parsed = parse(rawBody, PreferencesUpdateSchema, requestId);
  if (!parsed.ok) return parsed.response;
  const preferences = await ctx.service.updatePreferences(actorUserId, parsed.value);
  return ok(200, { ok: true, data: preferences });
}

function mapAuthError(err: unknown, requestId: string): HandlerResponse {
  if (err instanceof AuthError) return errorResponse(err.status, err.code, requestId);
  if (err instanceof z.ZodError) return errorResponse(422, "VALIDATION", requestId);
  if (err instanceof Error && err.message === "VALIDATION") return errorResponse(422, "VALIDATION", requestId);
  return errorResponse(500, "UNAVAILABLE", requestId);
}

export const SESSION_COOKIE = SESSION_COOKIE_NAME;
