import "server-only";
import { createDatabasePool } from "../db";
import { createPoolQueryable } from "../auth/runtime";
import type { TransactionalQueryable } from "../auth/session";
let runtime: TransactionalQueryable | undefined;
export function getSharingDatabase(): TransactionalQueryable {
  if (runtime) return runtime;
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("SHARING_RUNTIME_REQUIRED");
  runtime = createPoolQueryable(createDatabasePool(url));
  return runtime;
}
