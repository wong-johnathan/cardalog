import "server-only";
import { randomUUID } from "node:crypto";
import type { PasswordAuthConfig } from "./config";
import { normalizeAndValidateEmail } from "./email";
import { verifyPassword, hashPassword } from "./password";
import { generateOpaqueToken, hashOpaqueToken } from "./token";
import {
  createSession,
  resolveSession,
  revokeSession,
  revokeAllSessions,
  type AuthenticatedSubject,
  type Queryable,
} from "./session";
import { registerUser, type RegistrationInput, type RegistrationOptions } from "./registration";
import { getPreferences, updatePreferences } from "./preferences";
import {
  InvalidCredentialsError,
  PasswordAuthDisabledError,
} from "./errors";
import type { SessionStatus, Preferences } from "../../contracts/auth";

// Application auth facade. Password-disable is enforced CENTRALLY here for the
// entire password subtree (register/login/reset-request/reset-confirm/change):
// every password path checks config.enabled before touching state and can
// never issue a session when disabled. Google paths never consult the switch.
// The switch is server configuration only (see config.ts); email verification
// is not a credential path and is deliberately NOT gated by it.

export type AuthServiceDeps = Readonly<{
  db: Queryable;
  config: PasswordAuthConfig;
  now?: () => Date;
}>;

export type RegisterResult = Readonly<{
  user_id: string;
  session_token: string;
  verify_token: string;
  receipt_id: string;
}>;

export type LoginResult = Readonly<{
  user_id: string;
  session_token: string;
}>;

const RESET_TOKEN_TTL_MS = 60 * 60 * 1000; // 1 hour

export class AuthService {
  readonly #db: Queryable;
  readonly #config: PasswordAuthConfig;
  readonly #now: () => Date;

  constructor(deps: AuthServiceDeps) {
    this.#db = deps.db;
    this.#config = deps.config;
    this.#now = deps.now ?? (() => new Date());
  }

  #passwordGate(): void {
    if (!this.#config.enabled) throw new PasswordAuthDisabledError();
  }

  async register(input: RegistrationInput, options: RegistrationOptions): Promise<RegisterResult> {
    if (input.provider === "password") this.#passwordGate();
    const result = await registerUser(this.#db, input, { ...options, now: this.#now() });
    return {
      user_id: result.user_id,
      session_token: result.session.token,
      verify_token: result.verify_token,
      receipt_id: result.receipt_id,
    };
  }

  async login(email: string, password: string): Promise<LoginResult> {
    this.#passwordGate();
    const normalized = normalizeAndValidateEmail(email);
    const rows = await this.#db.query(
      `SELECT id, password_hash, disabled_at FROM "User" WHERE email_norm = $1`,
      [normalized],
    );
    const user = rows.rows[0] as { id: string; password_hash: string | null; disabled_at: Date | null } | undefined;
    // Generic failure for missing user, disabled user or bad password: no
    // account-existence leak (AC-020).
    if (!user || user.disabled_at !== null || user.password_hash == null) throw new InvalidCredentialsError();
    const valid = await verifyPassword(password, user.password_hash);
    if (!valid) throw new InvalidCredentialsError();
    const session = await createSession(this.#db, user.id, this.#now());
    return { user_id: user.id, session_token: session.token };
  }

  async logout(token: string): Promise<void> {
    // Revoking an unknown/expired token is a no-op success: the client is
    // signed out either way.
    await revokeSession(this.#db, token, this.#now());
  }

  async logoutAll(userId: string): Promise<number> {
    return revokeAllSessions(this.#db, userId, this.#now());
  }

  async session(token: string | null): Promise<SessionStatus> {
    if (!token) return { authenticated: false, password_auth_enabled: this.#config.enabled };
    const subject = await resolveSession(this.#db, token, this.#now());
    if (!subject) return { authenticated: false, password_auth_enabled: this.#config.enabled };
    return { authenticated: true, user: toAuthUser(subject) };
  }

  async resetRequest(email: string): Promise<void> {
    this.#passwordGate();
    // Only issue a token when the account exists, but respond identically
    // either way (no account enumeration).
    const normalized = normalizeAndValidateEmail(email);
    const rows = await this.#db.query(`SELECT id FROM "User" WHERE email_norm = $1`, [normalized]);
    const user = rows.rows[0] as { id: string } | undefined;
    if (!user) return;
    await this.#db.query(
      `INSERT INTO "AuthToken" (id, user_id, kind, token_hash, expires_at, consumed_at) VALUES ($1, $2, 'RESET', $3, $4, NULL)`,
      [randomUUID(), user.id, hashOpaqueToken(generateOpaqueToken()), new Date(this.#now().getTime() + RESET_TOKEN_TTL_MS)],
    );
  }

  async resetConfirm(token: string, newPassword: string): Promise<void> {
    this.#passwordGate();
    if (newPassword.length < 8 || newPassword.length > 1024) throw new Error("VALIDATION");
    const rows = await this.#db.query(
      `SELECT user_id FROM "AuthToken" WHERE token_hash = $1 AND kind = 'RESET' AND consumed_at IS NULL AND expires_at > $2`,
      [hashOpaqueToken(token), this.#now()],
    );
    const match = rows.rows[0] as { user_id: string } | undefined;
    if (!match) throw new InvalidCredentialsError();
    const passwordHash = await hashPassword(newPassword);
    await this.#db.query(`UPDATE "User" SET password_hash = $1 WHERE id = $2`, [passwordHash, match.user_id]);
    await this.#db.query(`UPDATE "AuthToken" SET consumed_at = $1 WHERE token_hash = $2 AND kind = 'RESET'`, [this.#now(), hashOpaqueToken(token)]);
    await revokeAllSessions(this.#db, match.user_id, this.#now());
  }

  async changePassword(userId: string, currentPassword: string, newPassword: string): Promise<void> {
    this.#passwordGate();
    if (newPassword.length < 8 || newPassword.length > 1024) throw new Error("VALIDATION");
    const rows = await this.#db.query(
      `SELECT password_hash FROM "User" WHERE id = $1`,
      [userId],
    );
    const user = rows.rows[0] as { password_hash: string | null } | undefined;
    if (!user || user.password_hash == null) throw new InvalidCredentialsError();
    if (!(await verifyPassword(currentPassword, user.password_hash))) throw new InvalidCredentialsError();
    const passwordHash = await hashPassword(newPassword);
    await this.#db.query(`UPDATE "User" SET password_hash = $1 WHERE id = $2`, [passwordHash, userId]);
    await revokeAllSessions(this.#db, userId, this.#now());
  }

  async verifyEmail(token: string): Promise<{ email_verified: boolean }> {
    // Verification is a password-subtree credential path (/api/auth/password/verify)
    // and is gated by the switch exactly like register/login/reset/change
    // (B2 contract line 4; ADR-004 "POST /api/auth/password/*" blanket).
    this.#passwordGate();
    const result = await this.#db.query(
      `UPDATE "AuthToken" SET consumed_at = $1 WHERE token_hash = $2 AND kind = 'VERIFY' AND consumed_at IS NULL AND expires_at > $1`,
      [this.#now(), hashOpaqueToken(token)],
    );
    return { email_verified: (result.rowCount ?? 0) > 0 };
  }

  async getPreferences(userId: string): Promise<Preferences> {
    return getPreferences(this.#db, userId);
  }

  async updatePreferences(userId: string, preferences: Preferences): Promise<Preferences> {
    return updatePreferences(this.#db, userId, preferences);
  }
}

function toAuthUser(subject: AuthenticatedSubject) {
  return {
    id: subject.user_id,
    display_name: subject.display_name,
    operator: subject.operator,
    email_verified: subject.email_verified,
    has_password: subject.has_password,
    google_linked: subject.google_linked,
  };
}
