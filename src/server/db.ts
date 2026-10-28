import "server-only";
import { Pool } from "pg";

// Lazy explicit factory: importing a page never opens a database connection.
// B1 owns Prisma generation/schema and the transaction kernel on this pool.
export function createDatabasePool(connectionString: string): Pool {
  const url = new URL(connectionString);
  if (!["postgres:", "postgresql:"].includes(url.protocol)) throw new Error("PostgreSQL URL required");
  return new Pool({ connectionString, max: 10, connectionTimeoutMillis: 3000, idleTimeoutMillis: 10000 });
}

// Server-created only: never accept a principal from request JSON.
export type AuthenticatedActor = Readonly<{ user_id: string; session_id: string }>;
export type InternalPrincipal = Readonly<{ worker: "due-transfer" | "ingestion" | "deletion" }>;
export type ServiceContext = Readonly<{ actor: AuthenticatedActor; request_id: string }>;
// Domain cards define their validated DTOs and implement object authorization.
export interface AuthorizedQuery<Input, Output> {
  execute(context: ServiceContext, input: Input): Promise<Output>;
}
export interface AuthorizedCommand<Input, Accepted, Current> {
  execute(context: ServiceContext, input: Input): Promise<import("../contracts/common").MutationResult<Accepted, Current>>;
}
