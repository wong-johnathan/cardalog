import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { runtimeFixture } from "../transactions/runtime-fixture";
import { AuthService } from "../../../src/server/auth/service";
import { REGISTRATION_COMMAND } from "../../../src/server/auth/registration";
import { PasswordAuthDisabledError } from "../../../src/server/auth/errors";
import {
  handlePasswordRegister,
  handlePasswordLogin,
  handleVerifyEmail,
  handleGoogleStart,
  handleSession,
} from "../../../src/server/auth/http";
import type { Queryable } from "../../../src/server/auth/session";

type PgClient = { query: (text: string, values?: unknown[]) => Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }> };

function toQueryable(client: PgClient): Queryable {
  return {
    query: async (text: string, values?: unknown[]) => {
      const r = await client.query(text, values);
      return { rows: r.rows as Record<string, unknown>[], rowCount: r.rowCount };
    },
  };
}

async function fixture() {
  const f = await runtimeFixture();
  try {
    await f.db.c.query("BEGIN");
    await f.db.c.query(`INSERT INTO "${f.db.schema}_guard".command VALUES($1,$2,'AUTH_REGISTER',1)`, [f.role, REGISTRATION_COMMAND]);
    await f.db.c.query(`GRANT INSERT ON "Session","AuthToken","UserProfile","ShareSetting","PreferredGame" TO "${f.role}"`);
    await f.db.c.query(`GRANT SELECT ON "AuthToken","UserProfile","ShareSetting","PreferredGame" TO "${f.role}"`);
    await f.db.c.query("COMMIT");
    return f;
  } catch (e) {
    await f.db.c.query("ROLLBACK");
    await f.close();
    throw e;
  }
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

// Test-only setup seam: the guarded runtime denies all non-recipe writes (even
// from the schema owner). To seed revoked/expired/disabled states we temporarily
// lift the guard_admit trigger on the target table, mutate as owner, then restore
// it. This changes no production gate and no recipe.
async function withGuardDisabled<T>(f: Fixture, tables: string[], fn: () => Promise<T>): Promise<T> {
  for (const t of tables) await f.db.c.query(`ALTER TABLE "${t}" DISABLE TRIGGER guard_admit`);
  try {
    return await fn();
  } finally {
    for (const t of tables) await f.db.c.query(`ALTER TABLE "${t}" ENABLE TRIGGER guard_admit`);
  }
}

const PASSWORD = "correct-horse-battery-staple";

it("registration issues a session and resolves to an authenticated subject", async () => {
  const f = await fixture();
  try {
    const service = new AuthService({ db: toQueryable(f.a), config: { enabled: true } });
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

    const user = (await f.db.c.query(`SELECT email_norm, operator, disabled_at FROM "User" WHERE id=$1`, [result.user_id])).rows[0];
    expect(user).toMatchObject({ email_norm: email, operator: false, disabled_at: null });
    const share = (await f.a.query(`SELECT profile_public, inventory_public FROM "ShareSetting" WHERE user_id=$1`, [result.user_id])).rows[0];
    expect(share).toEqual({ profile_public: false, inventory_public: false });
    expect((await f.a.query(`SELECT count(*)::int n FROM "Session" WHERE user_id=$1 AND revoked_at IS NULL`, [result.user_id])).rows[0].n).toBe(1);
  } finally {
    await f.close();
  }
});

it("session resolution fails closed for unknown, revoked, expired and disabled", async () => {
  const f = await fixture();
  try {
    const service = new AuthService({ db: toQueryable(f.a), config: { enabled: true } });
    const reg = () => service.register(
      { provider: "password", email: `${randomUUID()}@example.invalid`, password: PASSWORD, display_name: "U" },
      { command: REGISTRATION_COMMAND, idempotencyKey: randomUUID() },
    );

    const r1 = await reg();
    expect((await service.session("not-a-real-token")).authenticated).toBe(false);
    // revoked
    await withGuardDisabled(f, ["Session"], () => f.db.c.query(`UPDATE "Session" SET revoked_at=now() WHERE user_id=$1`, [r1.user_id]));
    expect((await service.session(r1.session_token)).authenticated).toBe(false);
    // expired
    const r2 = await reg();
    await withGuardDisabled(f, ["Session"], () => f.db.c.query(`UPDATE "Session" SET expires_at=now()-interval '1 hour' WHERE user_id=$1`, [r2.user_id]));
    expect((await service.session(r2.session_token)).authenticated).toBe(false);
    // disabled
    const r3 = await reg();
    await withGuardDisabled(f, ["User"], () => f.db.c.query(`UPDATE "User" SET disabled_at=now() WHERE id=$1`, [r3.user_id]));
    expect((await service.session(r3.session_token)).authenticated).toBe(false);
    // anonymous (no token)
    expect((await service.session(null)).authenticated).toBe(false);
  } finally {
    await f.close();
  }
});

it("enter_auth_v1 enforces owner identity and a live, non-disabled session", async () => {
  const f = await fixture();
  try {
    const enter = (actor: string, session: string, owner: string) =>
      f.a.query(`SELECT enter_auth_v1($1,$2,$3,$4,$5,$6,$7,$8) principal`, [
        "Fixture.v1", actor, session, owner, f.ids.variant, "auth-test", "e".repeat(64), randomUUID(),
      ]);
    // valid owner session
    await f.a.query("BEGIN");
    expect((await enter(f.ids.seller, f.session, f.ids.seller)).rows[0].principal).toBeTruthy();
    await f.a.query("ROLLBACK");
    // non-owner (buyer acting on seller) denied at the gate
    await f.a.query("BEGIN");
    await expect(enter(f.ids.buyer, f.buyerSession, f.ids.seller)).rejects.toMatchObject({ code: "42501" });
    await f.a.query("ROLLBACK");
    // expired session denied
    const expired = randomUUID();
    await withGuardDisabled(f, ["Session"], () =>
      f.db.c.query(`INSERT INTO "Session" (id,user_id,token_hash,expires_at) VALUES ($1,$2,'expired',now()-interval '1 hour')`, [expired, f.ids.seller]),
    );
    await f.a.query("BEGIN");
    await expect(enter(f.ids.seller, expired, f.ids.seller)).rejects.toMatchObject({ code: "42501" });
    await f.a.query("ROLLBACK");
    // disabled user denied
    await withGuardDisabled(f, ["User"], () => f.db.c.query(`UPDATE "User" SET disabled_at=now() WHERE id=$1`, [f.ids.seller]));
    await f.a.query("BEGIN");
    await expect(enter(f.ids.seller, f.session, f.ids.seller)).rejects.toMatchObject({ code: "42501" });
    await f.a.query("ROLLBACK");
  } finally {
    await f.close();
  }
});

it("password-disable blocks register/login/verify handlers with 403 and no session, Google stays", async () => {
  const f = await fixture();
  try {
    const service = new AuthService({ db: toQueryable(f.a), config: { enabled: false } });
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

    // Google OIDC path is NOT gated by the password switch.
    expect((await handleGoogleStart()).status).toBe(200);

    // No session/User was written: the seed still has exactly seller + buyer.
    expect((await f.db.c.query(`SELECT count(*)::int n FROM "User"`)).rows[0].n).toBe(2);
  } finally {
    await f.close();
  }
});

it("direct handler round-trip: register then session reports the authenticated subject", async () => {
  const f = await fixture();
  try {
    const service = new AuthService({ db: toQueryable(f.a), config: { enabled: true } });
    const ctx = { service };
    const email = `${randomUUID()}@example.invalid`;
    const register = await handlePasswordRegister(ctx, { email, password: PASSWORD, display_name: "Round Trip" });
    expect(register.status).toBe(201);
    expect(register.setCookies.length).toBeGreaterThan(0);

    const cookie = register.setCookies[0]!;
    const m = cookie.match(/^cardalog_session=([^;]*)/);
    expect(m).toBeTruthy();
    const token = decodeURIComponent(m![1]!);

    const session = await handleSession({ service, cookieHeader: `cardalog_session=${encodeURIComponent(token)}` });
    expect(session.status).toBe(200);
    const data = (session.body as { data: { authenticated: boolean; user?: { id: string } } }).data;
    expect(data.authenticated).toBe(true);
    expect(data.user!.id).toBe((register.body as { data: { user: { id: string } } }).data.user.id);

    // Registration surface in the handler actually persisted a session.
    const anonymous = await handleSession({ service, cookieHeader: null });
    expect((anonymous.body as { data: { authenticated: boolean } }).data.authenticated).toBe(false);
  } finally {
    await f.close();
  }
});

it("password-disable prevents any registration write (fail closed at the service)", async () => {
  const f = await fixture();
  try {
    const service = new AuthService({ db: toQueryable(f.a), config: { enabled: false } });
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

it("login session issuance fails closed without the B1 existing-user session recipe", async () => {
  const f = await fixture();
  try {
    const service = new AuthService({ db: toQueryable(f.a), config: { enabled: true } });
    const email = `${randomUUID()}@example.invalid`;
    const reg = await service.register(
      { provider: "password", email, password: PASSWORD, display_name: "Login" },
      { command: REGISTRATION_COMMAND, idempotencyKey: randomUUID() },
    );
    // B1 shipped registration (enter_registration_v1) but NOT the existing-user
    // session recipe that admits a fresh Session INSERT on login. The guard
    // therefore rejects the write with 42501 rather than issuing a session or
    // leaking account existence. This is the documented B2/B1 seam to close.
    await expect(service.login(email, PASSWORD)).rejects.toMatchObject({ code: "42501" });
    expect((await f.db.c.query(`SELECT count(*)::int n FROM "Session" WHERE user_id=$1`, [reg.user_id])).rows[0].n).toBe(1);
  } finally {
    await f.close();
  }
});

it("duplicate email registration aborts atomically without attach/merge (WB15)", async () => {
  const f = await fixture();
  try {
    const service = new AuthService({ db: toQueryable(f.a), config: { enabled: true } });
    const email = `${randomUUID()}@example.invalid`;
    const first = await service.register(
      { provider: "password", email, password: PASSWORD, display_name: "First" },
      { command: REGISTRATION_COMMAND, idempotencyKey: randomUUID() },
    );
    // A second registration of the same email must fail at the gate and roll
    // back: no second User, no attach/merge into the first, no stray session.
    await expect(
      service.register(
        { provider: "password", email, password: PASSWORD, display_name: "Second" },
        { command: REGISTRATION_COMMAND, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: "23505" });

    expect((await f.db.c.query(`SELECT count(*)::int n FROM "User" WHERE email_norm=$1`, [email])).rows[0].n).toBe(1);
    expect((await f.db.c.query(`SELECT count(*)::int n FROM "Session" WHERE user_id=$1`, [first.user_id])).rows[0].n).toBe(1);
    expect((await f.db.c.query(`SELECT count(*)::int n FROM "UserProfile" WHERE user_id=$1`, [first.user_id])).rows[0].n).toBe(1);
    // The first identity remains fully resolvable and canonical.
    expect((await service.session(first.session_token)).authenticated).toBe(true);
  } finally {
    await f.close();
  }
});
