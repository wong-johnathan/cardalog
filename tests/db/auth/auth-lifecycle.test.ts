import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { generateOpaqueToken, hashOpaqueToken } from "../../../src/server/auth/token";
import { runAuthMutation, authRequestHash, LOGIN_COMMAND } from "../../../src/server/auth/recipe";
import { preissueSession, insertSessionRow, type Queryable } from "../../../src/server/auth/session";
import { authFixture, PASSWORD, serviceOn, poolService, withGuardDisabled, toTransactionalQueryable, type AuthFixture } from "./fixture";
import type { AuthService } from "../../../src/server/auth/service";

const NEW_PASSWORD = "brand-new-password-9876";

async function register(f: AuthFixture, service: AuthService, email: string) {
  return service.register(
    { provider: "password", email, password: PASSWORD, display_name: "Lifecycle User" },
    { command: "register.v1", idempotencyKey: randomUUID() },
  );
}

it("login issues a second guarded session and resolves authenticated (B2V-01)", async () => {
  const f = await authFixture();
  try {
    const service = serviceOn(f);
    const email = `${randomUUID()}@example.invalid`;
    const reg = await register(f, service, email);
    const login = await service.login(email, PASSWORD);
    expect(login.user_id).toBe(reg.user_id);
    expect(login.session_token).not.toBe(reg.session_token);
    expect((await service.resolveSubject(login.session_token))?.user_id).toBe(reg.user_id);
    // Registration session and login session are both live (two sessions).
    expect((await f.db.c.query(`SELECT count(*)::int n FROM "Session" WHERE user_id=$1 AND revoked_at IS NULL`, [reg.user_id])).rows[0].n).toBe(2);
  } finally {
    await f.close();
  }
});

it("login fails closed for missing/disabled/bad-password accounts (no existence leak)", async () => {
  const f = await authFixture();
  try {
    const service = serviceOn(f);
    const email = `${randomUUID()}@example.invalid`;
    const reg = await register(f, service, email);
    await expect(service.login(email, "wrong-password-123")).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
    await expect(service.login(`${randomUUID()}@example.invalid`, PASSWORD)).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
    await withGuardDisabled(f, ["User"], () => f.db.c.query(`UPDATE "User" SET disabled_at=now() WHERE id=$1`, [reg.user_id]));
    await expect(service.login(email, PASSWORD)).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
  } finally {
    await f.close();
  }
});

it("logout revokes the session and clears the authenticated subject", async () => {
  const f = await authFixture();
  try {
    const service = serviceOn(f);
    const email = `${randomUUID()}@example.invalid`;
    const reg = await register(f, service, email);
    await service.logout(reg.session_token);
    expect(await service.resolveSubject(reg.session_token)).toBeNull();
    expect((await f.db.c.query(`SELECT count(*)::int n FROM "Session" WHERE id=$1 AND revoked_at IS NOT NULL`, [await sessionIdOf(f, reg.session_token)])).rows[0].n).toBe(1);
  } finally {
    await f.close();
  }
});

it("reset-request issues a guarded RESET token; reset-confirm rotates the password and revokes sessions", async () => {
  const f = await authFixture();
  try {
    const service = serviceOn(f);
    const email = `${randomUUID()}@example.invalid`;
    const reg = await register(f, service, email);
    await service.resetRequest(email);
    // The RESET token is emailed in production; seed a known one for the test.
    const rawToken = generateOpaqueToken();
    await withGuardDisabled(f, ["AuthToken"], () =>
      f.db.c.query(
        `INSERT INTO "AuthToken" (id, user_id, kind, token_hash, expires_at, consumed_at) VALUES ($1,$2,'RESET',$3, now()+interval '1 hour', NULL)`,
        [randomUUID(), reg.user_id, hashOpaqueToken(rawToken)],
      ),
    );
    await service.resetConfirm(rawToken, NEW_PASSWORD);
    // Token consumed, password rotated, prior session revoked.
    expect((await f.db.c.query(`SELECT count(*)::int n FROM "AuthToken" WHERE user_id=$1 AND kind='RESET' AND consumed_at IS NOT NULL`, [reg.user_id])).rows[0].n).toBe(1);
    expect(await service.resolveSubject(reg.session_token)).toBeNull();
    await expect(service.login(email, PASSWORD)).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
    const login = await service.login(email, NEW_PASSWORD);
    expect(login.user_id).toBe(reg.user_id);
  } finally {
    await f.close();
  }
});

it("reset-confirm rejects an unknown/expired token without touching state", async () => {
  const f = await authFixture();
  try {
    const service = serviceOn(f);
    const email = `${randomUUID()}@example.invalid`;
    await register(f, service, email);
    await expect(service.resetConfirm("not-a-real-token", NEW_PASSWORD)).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
    expect((await f.db.c.query(`SELECT count(*)::int n FROM "AuthToken" WHERE kind='RESET' AND consumed_at IS NOT NULL`)).rows[0].n).toBe(0);
  } finally {
    await f.close();
  }
});

it("change-password rotates the hash, revokes sessions and the new password logs in", async () => {
  const f = await authFixture();
  try {
    const service = serviceOn(f);
    const email = `${randomUUID()}@example.invalid`;
    const reg = await register(f, service, email);
    const actor = (await service.resolveSubject(reg.session_token))!;
    await service.changePassword(actor, PASSWORD, NEW_PASSWORD);
    await expect(service.login(email, PASSWORD)).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
    expect((await service.login(email, NEW_PASSWORD)).user_id).toBe(reg.user_id);
    // The session used to authenticate the change was revoked (all sessions).
    expect(await service.resolveSubject(reg.session_token)).toBeNull();
  } finally {
    await f.close();
  }
});

it("verify-email consumes the VERIFY token and flips server-derived verified status", async () => {
  const f = await authFixture();
  try {
    const service = serviceOn(f);
    const email = `${randomUUID()}@example.invalid`;
    const reg = await register(f, service, email);
    expect((await service.resolveSubject(reg.session_token))!.email_verified).toBe(false);
    await expect(service.verifyEmail(reg.verify_token)).resolves.toEqual({ email_verified: true });
    expect((await service.resolveSubject(reg.session_token))!.email_verified).toBe(true);
  } finally {
    await f.close();
  }
});

it("preferences update persists after verification; unverified sharing is denied (B2V-05)", async () => {
  const f = await authFixture();
  try {
    const service = serviceOn(f);
    const email = `${randomUUID()}@example.invalid`;
    const reg = await register(f, service, email);
    const unverified = (await service.resolveSubject(reg.session_token))!;
    // Enabling sharing while unverified fails closed and writes nothing.
    await expect(service.updatePreferences(unverified, { preferred_game: "POKEMON", profile_public: true, inventory_public: false }))
      .rejects.toMatchObject({ code: "VERIFICATION_REQUIRED" });
    expect((await f.db.c.query(`SELECT profile_public FROM "ShareSetting" WHERE user_id=$1`, [reg.user_id])).rows[0]).toEqual({ profile_public: false });

    // Verify, then the same write succeeds.
    await service.verifyEmail(reg.verify_token);
    const verified = (await service.resolveSubject(reg.session_token))!;
    const result = await service.updatePreferences(verified, { preferred_game: "POKEMON", profile_public: true, inventory_public: true });
    expect(result).toEqual({ preferred_game: "POKEMON", profile_public: true, inventory_public: true });
    expect(await service.getPreferences(reg.user_id)).toEqual({ preferred_game: "POKEMON", profile_public: true, inventory_public: true });
  } finally {
    await f.close();
  }
});

it("pool adapter: concurrent registrations, rollback + release on failure, and reuse (B2V-02)", async () => {
  const f = await authFixture();
  try {
    const { service, pool } = poolService(f);
    // Concurrent registrations on two pool clients — no cross-talk.
    const [a, b] = await Promise.all([
      register(f, service, `${randomUUID()}@example.invalid`),
      register(f, service, `${randomUUID()}@example.invalid`),
    ]);
    expect(a.user_id).not.toBe(b.user_id);

    // Duplicate email fails at the recipe gate; the transaction rolls back and
    // the pool client is released (reusable), not leaked.
    const email = `${randomUUID()}@example.invalid`;
    await register(f, service, email);
    await expect(register(f, service, email)).rejects.toMatchObject({ code: "23505" });

    // The pool is still fully usable afterward.
    const after = await register(f, service, `${randomUUID()}@example.invalid`);
    expect(after.user_id).toBeTruthy();
    expect(pool.idleCount).toBeGreaterThanOrEqual(1);
    await pool.end();
  } finally {
    await f.close();
  }
});

async function sessionIdOf(f: AuthFixture, token: string): Promise<string> {
  const rows = await f.db.c.query(`SELECT id FROM "Session" WHERE token_hash=$1`, [hashOpaqueToken(token)]);
  return String(rows.rows[0].id);
}

it("unknown-COMMIT retry is detected by the receipt-recovery guard (no double effect)", async () => {
  const f = await authFixture();
  try {
    const service = serviceOn(f);
    const email = `${randomUUID()}@example.invalid`;
    const reg = await register(f, service, email);
    const session = preissueSession();
    const db = toTransactionalQueryable(f.a);
    const key = "stable-idempotency-key";
    const hash = authRequestHash({ command: LOGIN_COMMAND, email });
    const recipe = {
      command: LOGIN_COMMAND,
      ownerId: reg.user_id,
      sessionId: session.id,
      tokenId: null,
      key,
      hash,
      receiptId: randomUUID(),
      resourceKind: "Session",
      resourceId: session.id,
      outcome: "CREATED",
      mutate: (q: Queryable) => insertSessionRow(q, reg.user_id, session),
    } as const;
    await runAuthMutation(db, { ...recipe, receiptId: recipe.receiptId });
    // Same original key/hash/session id (a retry after a lost COMMIT ACK) must be
    // detected by the prepare-time receipt-recovery check, never double-executed.
    await expect(runAuthMutation(db, { ...recipe, receiptId: randomUUID() })).rejects.toThrow(/receipt recovery required/);
    expect((await f.db.c.query(`SELECT count(*)::int n FROM "Session" WHERE token_hash=$1`, [session.token_hash])).rows[0].n).toBe(1);
  } finally {
    await f.close();
  }
});
