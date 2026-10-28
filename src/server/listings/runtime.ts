import "server-only";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../generated/prisma/client";
import { readSessionToken } from "../auth/cookie";
import { hashOpaqueToken } from "../auth/token";
import { ListingsService, type ListingsActor } from "./service";
import { handleListingsRequest, type ListingsAction } from "./http";

let runtime: { db: PrismaClient; key: Buffer } | undefined;
export function getRuntime() {
  if (runtime) return runtime;
  const url = process.env.DATABASE_URL;
  const secret = process.env.LISTINGS_PREVIEW_KEY;
  if (!url || !secret || !/^[0-9a-fA-F]{64}$/.test(secret)) throw new Error("LISTINGS_RUNTIME_REQUIRED");
  runtime = { db: new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) }), key: Buffer.from(secret, "hex") };
  return runtime;
}

// Same opaque-cookie trust boundary as auth/session.ts; identity only.
export async function resolveListingsActor(db: PrismaClient, request: Request): Promise<ListingsActor | null> {
  const token = readSessionToken(request.headers.get("cookie"));
  if (!token) return null;
  const [actor] = await db.$queryRawUnsafe<ListingsActor[]>('SELECT s.id session_id,s.user_id FROM "Session" s JOIN "User" u ON u.id=s.user_id WHERE s.token_hash=$1 AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp() AND u.disabled_at IS NULL', hashOpaqueToken(token));
  return actor ?? null;
}

export function listingsRoute(request: Request, action: ListingsAction) {
  return handleListingsRequest(request, action, { resolve: async (req) => {
    if (!readSessionToken(req.headers.get("cookie"))) return null;
    const { db, key } = getRuntime();
    const actor = await resolveListingsActor(db, req);
    return actor ? new ListingsService(db, actor, key) : null;
  } });
}
