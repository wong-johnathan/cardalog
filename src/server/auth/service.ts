import "server-only";
import { randomUUID } from "node:crypto";
import type { PasswordAuthConfig } from "./config";
import { normalizeAndValidateEmail } from "./email";
import { verifyPassword, hashPassword } from "./password";
import { generateOpaqueToken, hashOpaqueToken } from "./token";
import {
  insertSessionRow,
  preissueSession,
  resolveSession,
  revokeSessionById,
  revokeAllSessions,
  type AuthenticatedSubject,
  type TransactionalQueryable,
} from "./session";
import { registerUser, type RegistrationInput, type RegistrationOptions } from "./registration";
import { getPreferences } from "./preferences";
import { requireVerified, type Actor } from "./authorize";
import {
  InvalidCredentialsError,
  PasswordAuthDisabledError,
} from "./errors";
import {
  LOGIN_COMMAND,
  LOGOUT_COMMAND,
  RESET_REQUEST_COMMAND,
  RESET_CONFIRM_COMMAND,
  CHANGE_COMMAND,
  VERIFY_COMMAND,
  PREFERENCES_COMMAND,
  authRequestHash,
  newKey,
  runAuthMutation,
} from "./recipe";
import type { SessionStatus, Preferences } from "../../contracts/auth";
import { ResetMailSupervisor, type MailDelivery } from './reset-mail';

// Application auth facade. Password-disable is enforced CENTRALLY here for the
// entire password subtree (register/login/reset-request/reset-confirm/change):
// every password path checks config.enabled before touching state and can
// never issue a session when disabled. Google paths never consult the switch.
// Every existing-user mutation (login/logout/reset/change/verify/preferences)
// drives its own exact READY recipe on a single dedicated connection so the
// database admission gate — not this facade — is the authoritative writer.

export type AuthServiceDeps = Readonly<{
  db: TransactionalQueryable;
  config: PasswordAuthConfig;
  now?: () => Date;
  deliver?: MailDelivery;
}>;
export type AuthMail = Readonly<{ to: string; kind: 'VERIFY' | 'RESET'; token: string }>;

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
const MIN_PASSWORD = 8;
const MAX_PASSWORD = 1024;

function assertPasswordBounds(password: string): void {
  if (password.length < MIN_PASSWORD || password.length > MAX_PASSWORD) throw new Error("VALIDATION");
}

export class AuthService {
  readonly #db: TransactionalQueryable;
  readonly #config: PasswordAuthConfig;
  readonly #now: () => Date;
  readonly #deliver: ((mail: AuthMail) => Promise<void>) | undefined;
  readonly #resetMail: ResetMailSupervisor | undefined;

  constructor(deps: AuthServiceDeps) {
    this.#db = deps.db;
    this.#config = deps.config;
    this.#now = deps.now ?? (() => new Date());
    this.#deliver = deps.deliver;
    this.#resetMail = deps.deliver ? new ResetMailSupervisor(deps.deliver) : undefined;
  }

  #passwordGate(): void {
    if (!this.#config.enabled) throw new PasswordAuthDisabledError();
  }

  // Exposed so handlers can return the blanket 403 BEFORE payload/auth work
  // (B2V-06: disabled precedence over validation and auth).
  passwordEnabled(): boolean {
    return this.#config.enabled;
  }

  async register(input: RegistrationInput, options: RegistrationOptions): Promise<RegisterResult> {
    if (input.provider === "password") this.#passwordGate();
    const result = await registerUser(this.#db, input, { ...options, now: this.#now() });
    // Identity is committed: SMTP failure must not claim rollback or discard
    // the new session. No tokens or recipient addresses in diagnostic logs.
    if (input.provider === 'password' && input.email) await this.#send({to:normalizeAndValidateEmail(input.email),kind:'VERIFY',token:result.verify_token});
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
    if (!(await verifyPassword(password, user.password_hash))) throw new InvalidCredentialsError();

    const session = preissueSession(this.#now());
    const receiptId = randomUUID();
    await runAuthMutation(this.#db, {
      command: LOGIN_COMMAND,
      ownerId: user.id,
      sessionId: session.id,
      tokenId: null,
      key: newKey(),
      hash: authRequestHash({ command: LOGIN_COMMAND, email: normalized }),
      receiptId,
      resourceKind: "Session",
      resourceId: session.id,
      outcome: "CREATED",
      mutate: (q) => insertSessionRow(q, user.id, session),
    });
    return { user_id: user.id, session_token: session.token };
  }

  async logout(token: string): Promise<void> {
    // Revoking an unknown/expired/revoked token is a no-op success: the client
    // is signed out either way (and the handler always clears the cookie).
    const subject = await resolveSession(this.#db, token, this.#now());
    if (!subject) return;
    const receiptId = randomUUID();
    await runAuthMutation(this.#db, {
      command: LOGOUT_COMMAND,
      ownerId: subject.user_id,
      sessionId: subject.session_id,
      tokenId: null,
      key: newKey(),
      hash: authRequestHash({ command: LOGOUT_COMMAND, session_id: subject.session_id }),
      receiptId,
      resourceKind: "Session",
      resourceId: subject.session_id,
      outcome: "REVOKED",
      mutate: (q) => revokeSessionById(q, subject.session_id, this.#now()),
    });
  }

  async session(token: string | null): Promise<SessionStatus> {
    if (!token) return { authenticated: false, password_auth_enabled: this.#config.enabled };
    const subject = await resolveSession(this.#db, token, this.#now());
    if (!subject) return { authenticated: false, password_auth_enabled: this.#config.enabled };
    return { authenticated: true, user: toAuthUser(subject) };
  }

  // Full authenticated subject (with session id + server-derived flags) for
  // handlers that need the session identity to drive a guarded recipe.
  async resolveSubject(token: string | null): Promise<AuthenticatedSubject | null> {
    if (!token) return null;
    return resolveSession(this.#db, token, this.#now());
  }

  async resetRequest(email: string): Promise<void> {
    this.#passwordGate();
    // Only issue a token when the account exists. SMTP completion is never a
    // public response dependency, including failure, saturation and shutdown.
    // This removes the SMTP oracle, not every possible database timing signal.
    const normalized = normalizeAndValidateEmail(email);
    const rows = await this.#db.query(`SELECT id FROM "User" WHERE email_norm = $1`, [normalized]);
    const user = rows.rows[0] as { id: string } | undefined;
    if (!user) return;

    const tokenId = randomUUID();
    const token = generateOpaqueToken();
    const tokenHash = hashOpaqueToken(token);
    const expiresAt = new Date(this.#now().getTime() + RESET_TOKEN_TTL_MS);
    const receiptId = randomUUID();
    await runAuthMutation(this.#db, {
      command: RESET_REQUEST_COMMAND,
      ownerId: user.id,
      sessionId: null,
      tokenId,
      key: newKey(),
      hash: authRequestHash({ command: RESET_REQUEST_COMMAND, email: normalized }),
      receiptId,
      resourceKind: "AuthToken",
      resourceId: tokenId,
      outcome: "ISSUED",
      mutate: (q) =>
        q.query(
          `INSERT INTO "AuthToken" (id, user_id, kind, token_hash, expires_at, consumed_at) VALUES ($1, $2, 'RESET', $3, $4, NULL)`,
          [tokenId, user.id, tokenHash, expiresAt],
        ),
    });
    this.#resetMail?.submit({to:normalized,kind:'RESET',token});
  }

  async closeMailDelivery(): Promise<void> { await this.#resetMail?.shutdown(); }

  async #send(mail: AuthMail): Promise<void> {
    if (!this.#deliver) return;
    try { await this.#deliver(mail); }
    catch { console.warn('AUTH_MAIL_DELIVERY_FAILED: database outcome retained; check local mail service'); }
  }

  async resetConfirm(token: string, newPassword: string): Promise<void> {
    this.#passwordGate();
    assertPasswordBounds(newPassword);
    const tokenHash = hashOpaqueToken(token);
    const rows = await this.#db.query(
      `SELECT id, user_id FROM "AuthToken" WHERE token_hash = $1 AND kind = 'RESET' AND consumed_at IS NULL AND expires_at > $2`,
      [tokenHash, this.#now()],
    );
    const match = rows.rows[0] as { id: string; user_id: string } | undefined;
    if (!match) throw new InvalidCredentialsError();
    const passwordHash = await hashPassword(newPassword);
    const receiptId = randomUUID();
    await runAuthMutation(this.#db, {
      command: RESET_CONFIRM_COMMAND,
      ownerId: match.user_id,
      sessionId: null,
      tokenId: match.id,
      key: newKey(),
      hash: authRequestHash({ command: RESET_CONFIRM_COMMAND, token_hash: tokenHash }),
      receiptId,
      resourceKind: "User",
      resourceId: match.user_id,
      outcome: "RESET",
      mutate: async (q) => {
        await q.query(`UPDATE "User" SET password_hash = $1 WHERE id = $2`, [passwordHash, match.user_id]);
        await q.query(`UPDATE "AuthToken" SET consumed_at = $1 WHERE id = $2 AND kind = 'RESET'`, [this.#now(), match.id]);
        await revokeAllSessions(q, match.user_id, this.#now());
      },
    });
  }

  async changePassword(actor: AuthenticatedSubject, currentPassword: string, newPassword: string): Promise<void> {
    this.#passwordGate();
    assertPasswordBounds(newPassword);
    const rows = await this.#db.query(`SELECT password_hash FROM "User" WHERE id = $1`, [actor.user_id]);
    const user = rows.rows[0] as { password_hash: string | null } | undefined;
    if (!user || user.password_hash == null) throw new InvalidCredentialsError();
    if (!(await verifyPassword(currentPassword, user.password_hash))) throw new InvalidCredentialsError();
    const passwordHash = await hashPassword(newPassword);
    const receiptId = randomUUID();
    await runAuthMutation(this.#db, {
      command: CHANGE_COMMAND,
      ownerId: actor.user_id,
      sessionId: actor.session_id,
      tokenId: null,
      key: newKey(),
      hash: authRequestHash({ command: CHANGE_COMMAND, user_id: actor.user_id }),
      receiptId,
      resourceKind: "User",
      resourceId: actor.user_id,
      outcome: "CHANGED",
      mutate: async (q) => {
        await q.query(`UPDATE "User" SET password_hash = $1 WHERE id = $2`, [passwordHash, actor.user_id]);
        await revokeAllSessions(q, actor.user_id, this.#now());
      },
    });
  }

  async verifyEmail(token: string): Promise<{ email_verified: boolean }> {
    // Verification is a password-subtree credential path (/api/auth/password/verify)
    // and is gated by the switch exactly like register/login/reset/change
    // (B2 contract line 4; ADR-004 "POST /api/auth/password/*" blanket).
    this.#passwordGate();
    const tokenHash = hashOpaqueToken(token);
    const rows = await this.#db.query(
      `SELECT id, user_id FROM "AuthToken" WHERE token_hash = $1 AND kind = 'VERIFY' AND consumed_at IS NULL AND expires_at > $2`,
      [tokenHash, this.#now()],
    );
    const match = rows.rows[0] as { id: string; user_id: string } | undefined;
    if (!match) return { email_verified: false };
    const receiptId = randomUUID();
    await runAuthMutation(this.#db, {
      command: VERIFY_COMMAND,
      ownerId: match.user_id,
      sessionId: null,
      tokenId: match.id,
      key: newKey(),
      hash: authRequestHash({ command: VERIFY_COMMAND, token_hash: tokenHash }),
      receiptId,
      resourceKind: "AuthToken",
      resourceId: match.id,
      outcome: "CONSUMED",
      mutate: (q) => q.query(`UPDATE "AuthToken" SET consumed_at = $1 WHERE id = $2 AND kind = 'VERIFY'`, [this.#now(), match.id]),
    });
    return { email_verified: true };
  }

  async getPreferences(userId: string): Promise<Preferences> {
    return getPreferences(this.#db, userId);
  }

  async updatePreferences(actor: AuthenticatedSubject, preferences: Preferences): Promise<Preferences> {
    // Verified-sharing gate (B2V-05): enabling profile/inventory sharing is a
    // verified-identity operation. Enforced here with the server-derived
    // email_verified flag, and re-checked against current state in the DB seal.
    if (preferences.profile_public || preferences.inventory_public) {
      requireVerified(toActor(actor));
    }
    const receiptId = randomUUID();
    await runAuthMutation(this.#db, {
      command: PREFERENCES_COMMAND,
      ownerId: actor.user_id,
      sessionId: actor.session_id,
      tokenId: null,
      key: newKey(),
      hash: authRequestHash({ command: PREFERENCES_COMMAND, user_id: actor.user_id, ...preferences }),
      receiptId,
      resourceKind: "ShareSetting",
      resourceId: actor.user_id,
      outcome: "UPDATED",
      mutate: async (q) => {
        await q.query(`UPDATE "PreferredGame" SET game_code = $1 WHERE user_id = $2`, [preferences.preferred_game, actor.user_id]);
        await q.query(
          `UPDATE "ShareSetting" SET profile_public = $1, inventory_public = $2, updated_at = now() WHERE user_id = $3`,
          [preferences.profile_public, preferences.inventory_public, actor.user_id],
        );
      },
    });
    return preferences;
  }
}

function toActor(subject: AuthenticatedSubject): Actor {
  return { user_id: subject.user_id, operator: subject.operator, email_verified: subject.email_verified };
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
