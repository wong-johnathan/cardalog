import "server-only";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../generated/prisma/client";
import { readSessionToken } from "../auth/cookie";
import { hashOpaqueToken } from "../auth/token";
import { TrustService, type TrustActor } from "./service";
import { handleTrustRequest, type TrustAction } from "./http";

let runtime: { db: PrismaClient } | undefined;
export function getRuntime() {
  if (runtime) return runtime;
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("TRUST_RUNTIME_REQUIRED");
  runtime = { db: new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) }) };
  return runtime;
}

export async function resolveTrustActor(db: PrismaClient, request: Request): Promise<TrustActor | null> {
  const token = readSessionToken(request.headers.get("cookie"));
  if (!token) return null;
  const [actor] = await db.$queryRawUnsafe<TrustActor[]>('SELECT s.id session_id,s.user_id FROM "Session" s JOIN "User" u ON u.id=s.user_id WHERE s.token_hash=$1 AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp() AND u.disabled_at IS NULL', hashOpaqueToken(token));
  return actor ?? null;
}

export function trustRoute(request: Request, action: TrustAction) {
  return handleTrustRequest(request, action, { resolve: async (req) => {
    if (!readSessionToken(req.headers.get("cookie"))) return null;
    const { db } = getRuntime();
    const actor = await resolveTrustActor(db, req);
    return actor ? new TrustService(db, actor) : null;
  } });
}
