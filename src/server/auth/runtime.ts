import "server-only";
import { createDatabasePool } from "../db";
import { readPasswordAuthConfig } from "./config";
import { AuthService } from "./service";
import { smtpDelivery } from "./smtp";
import type { Pool } from "pg";
import type { Queryable, TransactionalQueryable } from "./session";

// Lazy process-wide auth service. Construction happens on first request only,
// so importing route modules never opens a database connection. DATABASE_URL
// is the single server-side connection source; AUTH_PASSWORD_ENABLED is read
// from server environment only (never a request value).

type PgQueryable = { query: (text: string, values?: unknown[]) => Promise<{ rows: unknown[]; rowCount: number | null }> };

// Exported so DB tests can drive the real production adapter over a pg.Pool.
export function createPoolQueryable(pool: Pool): TransactionalQueryable {
  const asQueryable = (client: PgQueryable): Queryable => ({
    query: async (text: string, values?: unknown[]) => {
      const result = await client.query(text, values);
      return { rows: result.rows as Record<string, unknown>[], rowCount: result.rowCount };
    },
  });
  const poolAsPg = pool as unknown as PgQueryable;
  return {
    query: (text, values) => asQueryable(poolAsPg).query(text, values),
    // ONE pool client for the whole guarded mutation: BEGIN, run, COMMIT, and
    // ROLLBACK + release on exactly that client on any error. This is what the
    // auth recipes require (context rows are transaction-id bound).
    transaction: async <T>(fn: (db: Queryable) => Promise<T>): Promise<T> => {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const result = await fn(asQueryable(client as unknown as PgQueryable));
        await client.query("COMMIT");
        return result;
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    },
  };
}

let service: AuthService | null = null;

export function getAuthService(): AuthService {
  if (service) return service;
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is required to resolve the auth service");
  const pool = createDatabasePool(url);
  service = new AuthService({ db: createPoolQueryable(pool), config: readPasswordAuthConfig(), ...(process.env.AUTH_SMTP_HOST ? {deliver:smtpDelivery()} : {}) });
  // Next owns process termination. Abort volatile reset delivery promptly;
  // abrupt termination can still lose mail, never the committed token row.
  for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => { void service?.closeMailDelivery(); });
  return service;
}

// Test seam: build a service over an injected queryable + config without
// touching process.env or opening a pool.
export function buildAuthService(db: TransactionalQueryable, enabled: boolean): AuthService {
  return new AuthService({ db, config: { enabled } });
}
