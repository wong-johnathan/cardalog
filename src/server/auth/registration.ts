import "server-only";
import { createHash, randomUUID } from "node:crypto";
import { canonicalPayload } from "../../contracts/common";
import { generateOpaqueToken, hashOpaqueToken } from "./token";
import { normalizeAndValidateEmail } from "./email";
import { hashPassword } from "./password";
import type { Queryable } from "./session";

// Registration drives the B1 identity-bootstrap recipe (migration 010):
//   enter_registration_v1 -> prepare_registration_v1 -> subordinate effect rows
//   (Session/AuthToken/UserProfile/ShareSetting/PreferredGame) -> receipt ->
//   seal_registration_v1.
// The database gate admits exactly one new identity with its canonical private
// defaults; any existing email/google/uuid conflicts abort atomically with no
// attach/merge and no login-as-that-user.

export type RegistrationProvider = "password" | "google";

export type RegistrationInput = Readonly<{
  provider: RegistrationProvider;
  display_name: string;
  email?: string; // password provider only
  password?: string; // password provider only
  google_sub?: string; // google provider only
}>;

export type RegistrationOptions = Readonly<{
  command: string;
  idempotencyKey: string;
  now?: Date;
  sessionTtlMs?: number;
  verifyTokenTtlMs?: number;
}>;

export type RegistrationResult = Readonly<{
  receipt_id: string;
  user_id: string;
  session: Readonly<{ id: string; token: string; expires_at: Date }>;
  verify_token: string;
}>;

const COMMAND_PATTERN = /^[A-Za-z][A-Za-z0-9]*\.v[1-9][0-9]*$/;

// The registration command name the deployment registers in the guard command
// registry (login -> recipe 'AUTH_REGISTER', revision 1). Alphanumeric + single
// revision suffix to satisfy the guard's command validation.
export const REGISTRATION_COMMAND = "register.v1";

function requestHash(input: RegistrationInput): string {
  // Deterministic idempotency digest over the identity keys actually supplied.
  const material = {
    provider: input.provider,
    email: input.email ?? null,
    google_sub: input.google_sub ?? null,
  };
  return createHash("sha256").update(canonicalPayload(material)).digest("hex");
}

function validateIdentity(input: RegistrationInput): { email: string | null; google: string | null } {
  let email: string | null = null;
  let google: string | null = null;
  if (input.provider === "password") {
    if (!input.email || !input.password) throw new Error("VALIDATION");
    email = normalizeAndValidateEmail(input.email);
    if (!input.password || input.password.length < 8 || input.password.length > 1024) throw new Error("VALIDATION");
  } else if (input.provider === "google") {
    if (!input.google_sub || /\s/.test(input.google_sub) || input.google_sub.length > 255) throw new Error("VALIDATION");
    google = input.google_sub;
  } else {
    throw new Error("VALIDATION");
  }
  return { email, google };
}

// The db.query surface must be a runtime connection with:
//   EXECUTE enter_registration_v1/prepare_registration_v1/seal_registration_v1
//   a command registry row (login, command, 'AUTH_REGISTER', 1)
//   INSERT on Session/AuthToken/UserProfile/ShareSetting/PreferredGame/MutationReceipt
//   SELECT on MutationPrincipal (for the receipt principal join)
export async function registerUser(
  db: Queryable,
  input: RegistrationInput,
  options: RegistrationOptions,
): Promise<RegistrationResult> {
  if (!COMMAND_PATTERN.test(options.command)) throw new Error("INVALID_COMMAND");
  const displayName = input.display_name?.trim();
  if (!displayName || displayName.length < 1 || displayName.length > 256) throw new Error("VALIDATION");
  const { email, google } = validateIdentity(input);
  const now = options.now ?? new Date();
  const sessionTtlMs = options.sessionTtlMs ?? 30 * 24 * 60 * 60 * 1000;
  const verifyTokenTtlMs = options.verifyTokenTtlMs ?? 24 * 60 * 60 * 1000;

  const userId = randomUUID();
  const sessionId = randomUUID();
  const tokenId = randomUUID();
  const receiptId = randomUUID();
  const sessionToken = generateOpaqueToken();
  const verifyToken = generateOpaqueToken();
  const sessionTokenHash = hashOpaqueToken(sessionToken);
  const verifyTokenHash = hashOpaqueToken(verifyToken);
  const passwordHash = input.provider === "password" ? await hashPassword(input.password!) : null;
  const hash = requestHash(input);

  const provider = input.provider;
  const sessionExpires = new Date(now.getTime() + sessionTtlMs);
  const tokenExpires = new Date(now.getTime() + verifyTokenTtlMs);

  // The registration recipe ties its context rows to the current transaction,
  // so the whole sequence MUST run in one explicit transaction on a dedicated
  // connection (the Queryable must be a single connection, not a pool).
  await db.query("BEGIN");
  try {
    const principal = await db.query(
      `SELECT enter_registration_v1($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) AS principal`,
      [
        options.command, userId, email, google, provider, passwordHash,
        sessionId, tokenId, options.idempotencyKey, hash, receiptId,
      ],
    );
    if (!principal.rows[0]) throw new Error("REGISTRATION_ENTRY_FAILED");

    await db.query(`SELECT prepare_registration_v1()`);

    await db.query(
      `INSERT INTO "Session" (id, user_id, token_hash, expires_at, revoked_at) VALUES ($1, $2, $3, $4, NULL)`,
      [sessionId, userId, sessionTokenHash, sessionExpires],
    );
    await db.query(
      `INSERT INTO "AuthToken" (id, user_id, kind, token_hash, expires_at, consumed_at) VALUES ($1, $2, 'VERIFY', $3, $4, NULL)`,
      [tokenId, userId, verifyTokenHash, tokenExpires],
    );
    await db.query(
      `INSERT INTO "UserProfile" (user_id, display_name) VALUES ($1, $2)`,
      [userId, displayName],
    );
    await db.query(`INSERT INTO "ShareSetting" (user_id) VALUES ($1)`, [userId]);
    await db.query(`INSERT INTO "PreferredGame" (user_id) VALUES ($1)`, [userId]);

    await db.query(
      `INSERT INTO "MutationReceipt" (id, principal_id, command, client_key, payload_hash, resource_kind, resource_id, result_version, outcome)
       SELECT $1, id, $2, $3, $4, 'User', $5, 0, 'REGISTERED' FROM "MutationPrincipal" WHERE user_id = $5`,
      [receiptId, options.command, options.idempotencyKey, hash, userId],
    );

    await db.query(`SELECT seal_registration_v1($1)`, [receiptId]);
    await db.query("COMMIT");
  } catch (err) {
    await db.query("ROLLBACK").catch(() => {});
    throw err;
  }

  return {
    receipt_id: receiptId,
    user_id: userId,
    session: { id: sessionId, token: sessionToken, expires_at: sessionExpires },
    verify_token: verifyToken,
  };
}
