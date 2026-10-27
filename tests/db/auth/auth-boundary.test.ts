import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { AuthService } from "../../../src/server/auth/service";
import { REGISTRATION_COMMAND } from "../../../src/server/auth/registration";
import { PasswordAuthDisabledError } from "../../../src/server/auth/errors";
import {
  handlePasswordRegister,
  handlePasswordLogin,
  handleVerifyEmail,
  handleGoogleStart,
  handleSession,
  handleLogout,
  handlePasswordChange,
  type HandlerContext,
} from "../../../src/server/auth/http";
import { authFixture, PASSWORD, serviceOn, withGuardDisabled } from "./fixture";

const OWN_ORIGIN = "https://cardalog.example";
const CSRF = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

function cookieHeader(sessionToken?: string, csrf: string = CSRF): string {
  const parts = [`cardalog_csrf=${encodeURIComponent(csrf)}`];
  if (sessionToken) parts.push(`cardalog_session=${encodeURIComponent(sessionToken)}`);
  return parts.join("; ");
}

function mutationCtx(service: AuthService, opts: Partial<HandlerContext> = {}): HandlerContext {
  return {
    service,
    cookieHeader: cookieHeader(),
    ownOrigin: OWN_ORIGIN,
    origin: OWN_ORIGIN,
    secFetchSite: "same-origin",
    contentType: "application/json",
    csrfHeader: CSRF,
    ...opts,
  };
}

it("registration issues a session and resolves to an authenticated subject", async () => {
  const f = await authFixture();
  try {
    const service = serviceOn(f);
    const email = `${randomUUID()}@example.invalid`;
    const result = await service.register(
      { provider: "password", email, password: PASSWORD, display_name: "Auth User" },
      { command: REGISTRATION_COMMAND, idempotencyKey: randomUUID() },
    );
    expect(result.session_token).toBeTruthy();
    expect(result.user_id).toBeTruthy();
    const status = await service.session(result.session_token);
    expect(status.authenticated).toBe(true);
    if (status.authenticated) {
      expect(status.user.id).toBe(result.user_id);
      expect(status.user.has_password).toBe(true);
      expect(status.user.google_linked).toBe(false);
      expect(status.user.operator).toBe(false);
    }
    const share = (await f.a.query(`SELECT profile_public, inventory_public FROM "ShareSetting" WHERE user_id=$1`, [result.user_id])).rows[0];
    expect(share).toEqual({ profile_public: false, inventory_public: false });
  } finally {
    await f.close();
  }
});

it("session resolution fails closed for unknown, revoked, expired and disabled", async () => {
  const f = await authFixture();
  try {
    const service = serviceOn(f);
    const reg = () =>
      service.register(
        { provider: "password", email: `${randomUUID()}@example.invalid`, password: PASSWORD, display_name: "U" },
        { command: REGISTRATION_COMMAND, idempotencyKey: randomUUID() },
      );
    const r1 = await reg();
    expect((await service.session("not-a-real-token")).authenticated).toBe(false);
    await withGuardDisabled(f, ["Session"], () => f.db.c.query(`UPDATE "Session" SET revoked_at=now() WHERE user_id=$1`, [r1.user_id]));
    expect((await service.session(r1.session_token)).authenticated).toBe(false);
    const r2 = await reg();
    await withGuardDisabled(f, ["Session"], () => f.db.c.query(`UPDATE "Session" SET expires_at=now()-interval '1 hour' WHERE user_id=$1`, [r2.user_id]));
    expect((await service.session(r2.session_token)).authenticated).toBe(false);
    const r3 = await reg();
    await withGuardDisabled(f, ["User"], () => f.db.c.query(`UPDATE "User" SET disabled_at=now() WHERE id=$1`, [r3.user_id]));
    expect((await service.session(r3.session_token)).authenticated).toBe(false);
    expect((await service.session(null)).authenticated).toBe(false);
  } finally {
    await f.close();
  }
});

it("enter_auth_v1 enforces owner identity and a live, non-disabled session", async () => {
  const f = await authFixture();
  try {
    const enter = (actor: string, session: string, owner: string) =>
      f.a.query(`SELECT enter_auth_v1($1,$2,$3,$4,$5,$6,$7,$8) principal`, [
        "Fixture.v1", actor, session, owner, f.ids.variant, "auth-test", "e".repeat(64), randomUUID(),
      ]);
    await f.a.query("BEGIN");
    expect((await enter(f.ids.seller, f.session, f.ids.seller)).rows[0].principal).toBeTruthy();
    await f.a.query("ROLLBACK");
    await f.a.query("BEGIN");
    await expect(enter(f.ids.buyer, f.buyerSession, f.ids.seller)).rejects.toMatchObject({ code: "42501" });
    await f.a.query("ROLLBACK");
    const expired = randomUUID();
    await withGuardDisabled(f, ["Session"], () =>
      f.db.c.query(`INSERT INTO "Session" (id,user_id,token_hash,expires_at) VALUES ($1,$2,'expired',now()-interval '1 hour')`, [expired, f.ids.seller]),
    );
    await f.a.query("BEGIN");
    await expect(enter(f.ids.seller, expired, f.ids.seller)).rejects.toMatchObject({ code: "42501" });
    await f.a.query("ROLLBACK");
    await withGuardDisabled(f, ["User"], () => f.db.c.query(`UPDATE "User" SET disabled_at=now() WHERE id=$1`, [f.ids.seller]));
    await f.a.query("BEGIN");
    await expect(enter(f.ids.seller, f.session, f.ids.seller)).rejects.toMatchObject({ code: "42501" });
    await f.a.query("ROLLBACK");
  } finally {
    await f.close();
  }
});

it("password-disable blocks register/login/verify handlers with 403 and no session; Google stays", async () => {
  const f = await authFixture();
  try {
    const service = serviceOn(f, false);
    const ctx = { service };
    const register = await handlePasswordRegister(ctx, { email: "a@example.invalid", password: PASSWORD, display_name: "A" });
    expect(register.status).toBe(403);
    expect(register.setCookies).toHaveLength(0);
    expect((register.body as { error: { code: string } }).error.code).toBe("FORBIDDEN");
    const login = await handlePasswordLogin(ctx, { email: "a@example.invalid", password: PASSWORD });
    expect(login.status).toBe(403);
    expect(login.setCookies).toHaveLength(0);
    const verify = await handleVerifyEmail(ctx, { token: "opaque" });
    expect(verify.status).toBe(403);
    expect((await handleGoogleStart()).status).toBe(200);
    expect((await f.db.c.query(`SELECT count(*)::int n FROM "User"`)).rows[0].n).toBe(2);
  } finally {
    await f.close();
  }
});

it("disabled precedence: invalid body and anonymous change return 403 before validation/auth (B2V-06)", async () => {
  const f = await authFixture();
  try {
    const service = serviceOn(f, false);
    // Invalid payload must still be a blanket 403 (not 422) when disabled.
    const invalid = await handlePasswordRegister({ service }, { bogus: 123 });
    expect(invalid.status).toBe(403);
    expect(invalid.setCookies).toHaveLength(0);
    // Anonymous change must be 403 (not 401) when disabled — no cookie issued.
    const change = await handlePasswordChange({ service }, { current_password: "x", new_password: NEW_PW });
    expect(change.status).toBe(403);
    expect(change.setCookies).toHaveLength(0);
    const reset = await handlePasswordLogin({ service }, "not-even-json");
    expect(reset.status).toBe(403);
  } finally {
    await f.close();
  }
});

it("same-origin/CSRF gate: hostile/missing/null Origin, simple content-type and invalid token fail (B2V-04)", async () => {
  const f = await authFixture();
  try {
    const service = serviceOn(f);
    const body = { email: "a@example.invalid", password: PASSWORD, display_name: "A" };
    // Positive: valid same-origin + CSRF + JSON.
    expect((await handlePasswordRegister(mutationCtx(service), body)).status).toBe(201);
    // Hostile Origin.
    expect((await handlePasswordRegister(mutationCtx(service, { origin: "https://attacker.invalid" }), body)).status).toBe(403);
    // Missing Origin.
    expect((await handlePasswordRegister(mutationCtx(service, { origin: null }), body)).status).toBe(403);
    // Null Origin (sandboxed iframe / non-HTTP).
    expect((await handlePasswordRegister(mutationCtx(service, { origin: "null" }), body)).status).toBe(403);
    // Cross-site fetch metadata.
    expect((await handlePasswordRegister(mutationCtx(service, { secFetchSite: "cross-site" }), body)).status).toBe(403);
    // Simple content type (form-style CSRF).
    expect((await handlePasswordRegister(mutationCtx(service, { contentType: "text/plain" }), body)).status).toBe(422);
    // Invalid / absent CSRF token.
    expect((await handlePasswordRegister(mutationCtx(service, { csrfHeader: "bad-token" }), body)).status).toBe(403);
    expect((await handlePasswordRegister(mutationCtx(service, { csrfHeader: null }), body)).status).toBe(403);
    // Logout is also a protected mutation.
    expect((await handleLogout(mutationCtx(service, { origin: "https://attacker.invalid" }))).status).toBe(403);
  } finally {
    await f.close();
  }
});

it("direct handler round-trip: register then session reports the authenticated subject", async () => {
  const f = await authFixture();
  try {
    const service = serviceOn(f);
    const email = `${randomUUID()}@example.invalid`;
    const register = await handlePasswordRegister(mutationCtx(service), { email, password: PASSWORD, display_name: "Round Trip" });
    expect(register.status).toBe(201);
    expect(register.setCookies.length).toBeGreaterThan(0);
    const cookie = register.setCookies.find((c) => c.startsWith("cardalog_session="))!;
    const m = cookie.match(/^cardalog_session=([^;]*)/);
    expect(m).toBeTruthy();
    const token = decodeURIComponent(m![1]!);
    const session = await handleSession({ service, cookieHeader: cookieHeader(token) });
    expect(session.status).toBe(200);
    const data = (session.body as { data: { authenticated: boolean; user?: { id: string } } }).data;
    expect(data.authenticated).toBe(true);
    expect(data.user!.id).toBe((register.body as { data: { user: { id: string } } }).data.user.id);
    const anonymous = await handleSession({ service, cookieHeader: null });
    expect((anonymous.body as { data: { authenticated: boolean } }).data.authenticated).toBe(false);
  } finally {
    await f.close();
  }
});

it("password-disable prevents any registration write (fail closed at the service)", async () => {
  const f = await authFixture();
  try {
    const service = serviceOn(f, false);
    await expect(
      service.register(
        { provider: "password", email: `${randomUUID()}@example.invalid`, password: PASSWORD, display_name: "X" },
        { command: REGISTRATION_COMMAND, idempotencyKey: randomUUID() },
      ),
    ).rejects.toBeInstanceOf(PasswordAuthDisabledError);
    expect((await f.db.c.query(`SELECT count(*)::int n FROM "User"`)).rows[0].n).toBe(2);
  } finally {
    await f.close();
  }
});

it("duplicate email registration aborts atomically without attach/merge (WB15)", async () => {
  const f = await authFixture();
  try {
    const service = serviceOn(f);
    const email = `${randomUUID()}@example.invalid`;
    const first = await service.register(
      { provider: "password", email, password: PASSWORD, display_name: "First" },
      { command: REGISTRATION_COMMAND, idempotencyKey: randomUUID() },
    );
    await expect(
      service.register(
        { provider: "password", email, password: PASSWORD, display_name: "Second" },
        { command: REGISTRATION_COMMAND, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: "23505" });
    expect((await f.db.c.query(`SELECT count(*)::int n FROM "User" WHERE email_norm=$1`, [email])).rows[0].n).toBe(1);
    expect((await f.db.c.query(`SELECT count(*)::int n FROM "Session" WHERE user_id=$1`, [first.user_id])).rows[0].n).toBe(1);
    expect((await service.session(first.session_token)).authenticated).toBe(true);
  } finally {
    await f.close();
  }
});

const NEW_PW = "new-password-123456";
