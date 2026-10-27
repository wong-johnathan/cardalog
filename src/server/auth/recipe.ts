import "server-only";
import { createHash, randomUUID } from "node:crypto";
import { canonicalPayload } from "../../contracts/common";
import type { Queryable, TransactionalQueryable } from "./session";

// Existing-user auth lifecycle recipes (REPORT r2 §5.2 / B2V-01). Each command
// is registered in the guard command registry as login -> recipe -> revision 1.
// The recipes drive enter_user_v1 -> prepare_user_v1 -> (admitted effect rows)
// -> MutationReceipt -> seal_user_v1 on a single dedicated connection.

export const LOGIN_COMMAND = "login.v1";
export const LOGOUT_COMMAND = "logout.v1";
export const RESET_REQUEST_COMMAND = "resetrequest.v1";
export const RESET_CONFIRM_COMMAND = "resetconfirm.v1";
export const CHANGE_COMMAND = "change.v1";
export const VERIFY_COMMAND = "verify.v1";
export const PREFERENCES_COMMAND = "preferences.v1";

const COMMAND_PATTERN = /^[A-Za-z][A-Za-z0-9]*\.v[1-9][0-9]*$/;

export function assertCommand(command: string): void {
  if (!COMMAND_PATTERN.test(command)) throw new Error("INVALID_COMMAND");
}

// Deterministic idempotency digest over non-secret request identity only. The
// opaque token is never hashed into this (its hash is already irreversible);
// passwords and raw tokens never appear.
export function authRequestHash(material: Record<string, unknown>): string {
  return createHash("sha256").update(canonicalPayload(material)).digest("hex");
}

export type AuthMutation = Readonly<{
  command: string;
  ownerId: string;
  sessionId: string | null;
  tokenId: string | null;
  key: string;
  hash: string;
  receiptId: string;
  resourceKind: string;
  resourceId: string;
  outcome: string;
  mutate: (db: Queryable) => Promise<unknown>;
}>;

// Single-connection guarded mutation wrapper. Runs enter/prepare, the recipe's
// exact effect writes, the receipt insert and the seal inside one transaction
// on one pool client. On any error the client rolls back and is released, and
// the caller's error propagates untouched.
export async function runAuthMutation(db: TransactionalQueryable, m: AuthMutation): Promise<void> {
  assertCommand(m.command);
  await db.transaction(async (q) => {
    await q.query(`SELECT enter_user_v1($1,$2,$3,$4,$5,$6,$7)`, [
      m.command,
      m.ownerId,
      m.sessionId,
      m.tokenId,
      m.key,
      m.hash,
      m.receiptId,
    ]);
    await q.query(`SELECT prepare_user_v1()`);
    await m.mutate(q);
    await q.query(
      `INSERT INTO "MutationReceipt" (id, principal_id, command, client_key, payload_hash, resource_kind, resource_id, result_version, outcome)
       SELECT $1, id, $2, $3, $4, $5, $6, 1, $7 FROM "MutationPrincipal" WHERE user_id = $8`,
      [m.receiptId, m.command, m.key, m.hash, m.resourceKind, m.resourceId, m.outcome, m.ownerId],
    );
    await q.query(`SELECT seal_user_v1($1)`, [m.receiptId]);
  });
}

export function newKey(): string {
  return randomUUID();
}
