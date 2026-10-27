import "server-only";
import { createDatabasePool } from "../db";
import { readPasswordAuthConfig } from "./config";
import { AuthService } from "./service";
import type { Queryable } from "./session";

// Lazy process-wide auth service. Construction happens on first request only,
// so importing route modules never opens a database connection. DATABASE_URL
// is the single server-side connection source; AUTH_PASSWORD_ENABLED is read
// from server environment only (never a request value).

function toQueryable(pool: ReturnType<typeof createDatabasePool>): Queryable {
  return {
    query: async (text: string, values?: unknown[]) => {
      const result = await pool.query(text, values);
      return { rows: result.rows as Record<string, unknown>[], rowCount: result.rowCount };
    },
  };
}

let service: AuthService | null = null;

export function getAuthService(): AuthService {
  if (service) return service;
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is required to resolve the auth service");
  const pool = createDatabasePool(url);
  service = new AuthService({ db: toQueryable(pool), config: readPasswordAuthConfig() });
  return service;
}

// Test seam: build a service over an injected queryable + config without
// touching process.env or opening a pool.
export function buildAuthService(db: Queryable, enabled: boolean): AuthService {
  return new AuthService({ db, config: { enabled } });
}
