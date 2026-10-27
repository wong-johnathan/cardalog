import "server-only";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../generated/prisma/client";
import { readSessionToken } from "../auth/cookie";
import { hashOpaqueToken } from "../auth/token";
import { DealsService, type DealsActor } from "./service";
import { handleDealsRequest, type DealsAction } from "./http";

let runtime: { db: PrismaClient; key: Buffer } | undefined;
export function getRuntime() {
  if (runtime) return runtime;
  const url = process.env.DATABASE_URL;
  const secret = process.env.DEALS_PREVIEW_KEY;
  // Stable secret across processes/restarts; never fall back to an ephemeral or
  // public default. Deployment registration/grants remain the B9 provisioner's job.
  if (!url || !secret || !/^[0-9a-fA-F]{64}$/.test(secret)) throw new Error("DEALS_RUNTIME_REQUIRED");
  runtime = { db: new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) }), key: Buffer.from(secret, "hex") };
  return runtime;
}

// Same opaque-cookie trust boundary as auth/session.ts and inventory runtime.
export async function resolveDealsActor(db: PrismaClient, request: Request): Promise<DealsActor | null> {
  const token = readSessionToken(request.headers.get("cookie"));
  if (!token) return null;
  const [actor] = await db.$queryRawUnsafe<DealsActor[]>('SELECT s.id session_id,s.user_id FROM "Session" s JOIN "User" u ON u.id=s.user_id WHERE s.token_hash=$1 AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp() AND u.disabled_at IS NULL', hashOpaqueToken(token));
  return actor ?? null;
}

export function dealsRoute(request: Request, action: DealsAction) {
  return handleDealsRequest(request, action, { resolve: async (req) => {
    if (!readSessionToken(req.headers.get("cookie"))) return null;
    const { db, key } = getRuntime();
    const actor = await resolveDealsActor(db, req);
    return actor ? new DealsService(db, actor, key) : null;
  } });
}
