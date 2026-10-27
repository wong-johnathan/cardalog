import { vi } from "vitest";
vi.mock("server-only", () => ({}));
import pg from "pg";
import { runtimeFixture } from "../transactions/runtime-fixture";
import { AuthService } from "../../../src/server/auth/service";
import { REGISTRATION_COMMAND } from "../../../src/server/auth/registration";
import {
  LOGIN_COMMAND,
  LOGOUT_COMMAND,
  RESET_REQUEST_COMMAND,
  RESET_CONFIRM_COMMAND,
  CHANGE_COMMAND,
  VERIFY_COMMAND,
  PREFERENCES_COMMAND,
} from "../../../src/server/auth/recipe";
import { createPoolQueryable } from "../../../src/server/auth/runtime";
import type { Queryable, TransactionalQueryable } from "../../../src/server/auth/session";

export const PASSWORD = "correct-horse-battery-staple";

// Shared auth DB fixture: a fully-provisioned guarded schema with the B2
// existing-user recipes registered and the exact runtime DML grants the auth
// service needs (INSERT/SELECT on subordinate identity tables, UPDATE on
// User/Session/AuthToken/PreferredGame/ShareSetting). The generic fixture
// already grants SELECT on User/Session/MutationReceipt/MutationPrincipal and
// INSERT on MutationReceipt.
export async function authFixture() {
  const f = await runtimeFixture();
  try {
    await f.db.c.query("BEGIN");
    await f.db.c.query(
      `INSERT INTO "${f.db.schema}_guard".command VALUES
         ($1,$2,'AUTH_REGISTER',1),
         ($1,$3,'SESSION_LOGIN',1),($1,$4,'SESSION_LOGOUT',1),($1,$5,'TOKEN_ISSUE',1),
         ($1,$6,'PASSWORD_RESET',1),($1,$7,'PASSWORD_CHANGE',1),($1,$8,'TOKEN_CONSUME',1),
         ($1,$9,'PREFERENCES',1)`,
      [
        f.role, REGISTRATION_COMMAND, LOGIN_COMMAND, LOGOUT_COMMAND,
        RESET_REQUEST_COMMAND, RESET_CONFIRM_COMMAND, CHANGE_COMMAND,
        VERIFY_COMMAND, PREFERENCES_COMMAND,
      ],
    );
    await f.db.c.query(`GRANT INSERT ON "Session","AuthToken","UserProfile","ShareSetting","PreferredGame" TO "${f.role}"`);
    await f.db.c.query(`GRANT SELECT ON "AuthToken","UserProfile","ShareSetting","PreferredGame" TO "${f.role}"`);
    await f.db.c.query(`GRANT UPDATE ON "User","Session","AuthToken","PreferredGame","ShareSetting" TO "${f.role}"`);
    await f.db.c.query("COMMIT");
    return f;
  } catch (e) {
    await f.db.c.query("ROLLBACK");
    await f.close();
    throw e;
  }
}

export type AuthFixture = Awaited<ReturnType<typeof authFixture>>;

type AnyClient = { query: (text: string, values?: unknown[]) => Promise<{ rows: unknown[]; rowCount: number | null }> };

// Single-connection TransactionalQueryable: BEGIN/COMMIT on that exact client
// (the single pg.Client f.a/f.b), rollback + no release on error. Mirrors the
// production createPoolQueryable contract minus the pool.
export function toTransactionalQueryable(client: AnyClient): TransactionalQueryable {
  const q: Queryable = {
    query: async (text, values) => {
      const r = await client.query(text, values);
      return { rows: r.rows as Record<string, unknown>[], rowCount: r.rowCount };
    },
  };
  return {
    query: q.query,
    transaction: async (fn) => {
      await client.query("BEGIN");
      try {
        const result = await fn(q);
        await client.query("COMMIT");
        return result;
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        throw err;
      }
    },
  };
}

// Service over a single client (deterministic functional tests).
export function serviceOn(f: AuthFixture, enabled = true): AuthService {
  return new AuthService({ db: toTransactionalQueryable(f.a as unknown as AnyClient), config: { enabled } });
}

// Service over a REAL pg.Pool (production adapter) for the pool-affinity tests.
export function poolService(f: AuthFixture, enabled = true): { service: AuthService; pool: pg.Pool } {
  const pool = new pg.Pool(f.roleSettings);
  const service = new AuthService({ db: createPoolQueryable(pool), config: { enabled } });
  return { service, pool };
}

// Seed revoked/expired/disabled/reset-token states by lifting the guard_admit
// trigger on the target table, mutating as owner, then restoring it. Changes no
// production gate and no recipe.
export async function withGuardDisabled<T>(f: AuthFixture, tables: string[], fn: () => Promise<T>): Promise<T> {
  for (const t of tables) await f.db.c.query(`ALTER TABLE "${t}" DISABLE TRIGGER guard_admit`);
  try {
    return await fn();
  } finally {
    for (const t of tables) await f.db.c.query(`ALTER TABLE "${t}" ENABLE TRIGGER guard_admit`);
  }
}
