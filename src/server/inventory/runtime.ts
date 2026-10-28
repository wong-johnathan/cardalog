import "server-only";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../generated/prisma/client";
import { readSessionToken } from "../auth/cookie";
import { hashOpaqueToken } from "../auth/token";
import { InventoryService, type InventoryActor } from "./service";
import { handleInventoryRequest, type InventoryAction } from "./http";
import { handleValuationRequest, InventoryValuationReader } from "./valuation";

let runtime: { db: PrismaClient; key: Buffer } | undefined;
export function getRuntime() {
  if (runtime) return runtime;
  const url = process.env.DATABASE_URL;
  const secret = process.env.INVENTORY_PREVIEW_KEY;
  // Stable secret across processes/restarts; never fall back to an ephemeral or
  // public default. Deployment registration/grants remain the B9 provisioner's job.
  if (!url || !secret || !/^[0-9a-fA-F]{64}$/.test(secret)) throw new Error("INVENTORY_RUNTIME_REQUIRED");
  runtime = { db: new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) }), key: Buffer.from(secret, "hex") };
  return runtime;
}

// Same opaque-cookie trust boundary as auth/session.ts, selecting only identity
// here: inventory needs neither profile contacts nor password/Google metadata.
// This read requires no missing B2 session mutation recipe.
export async function resolveInventoryActor(db: PrismaClient, request: Request): Promise<InventoryActor | null> {
  const token = readSessionToken(request.headers.get("cookie"));
  if (!token) return null;
  const [actor] = await db.$queryRawUnsafe<InventoryActor[]>('SELECT s.id session_id,s.user_id FROM "Session" s JOIN "User" u ON u.id=s.user_id WHERE s.token_hash=$1 AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp() AND u.disabled_at IS NULL', hashOpaqueToken(token));
  return actor ?? null;
}

export function inventoryRoute(request: Request, action: InventoryAction) {
  return handleInventoryRequest(request, action, { resolve: async req => {
    // Anonymous requests do not even construct a pool or require deployment keys.
    if (!readSessionToken(req.headers.get("cookie"))) return null;
    const { db, key } = getRuntime();
    const actor = await resolveInventoryActor(db, req);
    return actor ? new InventoryService(db, actor, key) : null;
  } });
}

export function valuationRoute(request: Request) {
  return handleValuationRequest(request, async req => {
    if (!readSessionToken(req.headers.get("cookie"))) return null;
    const { db } = getRuntime();
    const actor = await resolveInventoryActor(db, req);
    return actor ? new InventoryValuationReader(db, actor) : null;
  });
}
