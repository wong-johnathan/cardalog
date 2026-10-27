import "server-only";
import { randomUUID } from "node:crypto";
import { generateOpaqueToken, hashOpaqueToken } from "./token";

// Minimal structural query surface satisfied by pg.Pool and pg.Client without
// importing pg into browser-adjacent code paths.
export interface Queryable {
  query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }>;
}

export type SessionRecord = Readonly<{
  id: string;
  user_id: string;
  token_hash: string;
  expires_at: Date;
  revoked_at: Date | null;
}>;

export type AuthenticatedSubject = Readonly<{
  user_id: string;
  session_id: string;
  display_name: string;
  operator: boolean;
  email_verified: boolean;
  has_password: boolean;
  google_linked: boolean;
}>;

export const DEFAULT_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

function sessionFromRow(row: Record<string, unknown>): SessionRecord {
  return {
    id: String(row.id),
    user_id: String(row.user_id),
    token_hash: String(row.token_hash),
    expires_at: row.expires_at as Date,
    revoked_at: (row.revoked_at as Date | null) ?? null,
  };
}

function subjectFromRow(row: Record<string, unknown>): AuthenticatedSubject {
  return {
    user_id: String(row.user_id),
    session_id: String(row.session_id),
    display_name: String(row.display_name),
    operator: Boolean(row.operator),
    email_verified: Boolean(row.email_verified),
    has_password: row.password_hash != null,
    google_linked: row.google_sub != null,
  };
}

// Resolve a presented opaque session token to an active, non-disabled subject.
// Read-only: this is the single server-side trust point for "who is calling".
// Expired/revoked sessions and disabled users resolve to null (fail closed).
export async function resolveSession(
  db: Queryable,
  token: string,
  now: Date = new Date(),
): Promise<AuthenticatedSubject | null> {
  const hash = hashOpaqueToken(token);
  const result = await db.query(
    `SELECT s.id AS session_id, u.id AS user_id, u.operator, u.password_hash, u.google_sub, u.disabled_at,
            p.display_name,
            (u.google_sub IS NOT NULL OR EXISTS (
              SELECT 1 FROM "AuthToken" t WHERE t.user_id = u.id AND t.kind = 'VERIFY' AND t.consumed_at IS NOT NULL
            )) AS email_verified
       FROM "Session" s
       JOIN "User" u ON u.id = s.user_id
       JOIN "UserProfile" p ON p.user_id = u.id
      WHERE s.token_hash = $1
        AND s.revoked_at IS NULL
        AND s.expires_at > $2
        AND u.disabled_at IS NULL`,
    [hash, now],
  );
  const row = result.rows[0];
  if (!row) return null;
  return subjectFromRow(row);
}

export type NewSession = Readonly<{
  id: string;
  token: string;
  token_hash: string;
  expires_at: Date;
}>;

// Issue a session for an already-registered user. NOTE: in a guarded deployment
// this INSERT is admitted only by the existing-user session recipe (REPORT r2
// §5.2 "own exact READY recipes"), which B1 did not ship; without that recipe
// the auth_admit_v1 gate rejects the write with SQLSTATE 42501 (fail closed).
// Registration issues its session atomically via enter_registration_v1 instead.
export async function createSession(
  db: Queryable,
  userId: string,
  now: Date = new Date(),
  ttlMs: number = DEFAULT_SESSION_TTL_MS,
): Promise<NewSession> {
  const id = randomUUID();
  const token = generateOpaqueToken();
  const token_hash = hashOpaqueToken(token);
  const expires_at = new Date(now.getTime() + ttlMs);
  await db.query(
    `INSERT INTO "Session" (id, user_id, token_hash, expires_at, revoked_at) VALUES ($1, $2, $3, $4, NULL)`,
    [id, userId, token_hash, expires_at],
  );
  return { id, token, token_hash, expires_at };
}

// Revoke a single session by its token hash. Same guarded-deployment caveat as
// createSession: the write requires the existing-user session recipe.
export async function revokeSession(db: Queryable, token: string, now: Date = new Date()): Promise<boolean> {
  const result = await db.query(
    `UPDATE "Session" SET revoked_at = $1 WHERE token_hash = $2 AND revoked_at IS NULL`,
    [now, hashOpaqueToken(token)],
  );
  return (result.rowCount ?? 0) > 0;
}

// Revoke every live session for a user (account-disable/credential reset).
export async function revokeAllSessions(db: Queryable, userId: string, now: Date = new Date()): Promise<number> {
  const result = await db.query(
    `UPDATE "Session" SET revoked_at = $1 WHERE user_id = $2 AND revoked_at IS NULL`,
    [now, userId],
  );
  return result.rowCount ?? 0;
}

export { sessionFromRow };
