import "server-only";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../generated/prisma/client";
import { readSessionToken } from "../auth/cookie";
import { hashOpaqueToken } from "../auth/token";
import { ModerationService, type ModerationActor } from "./service";
import { handleModerationRequest, type ModerationAction } from "./http";

let runtime: { db: PrismaClient } | undefined;
export function getRuntime() {
  if (runtime) return runtime;
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("MODERATION_RUNTIME_REQUIRED");
  runtime = { db: new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) }) };
  return runtime;
}

export async function resolveModerationActor(db: PrismaClient, request: Request): Promise<ModerationActor | null> {
  const token = readSessionToken(request.headers.get("cookie"));
  if (!token) return null;
  const [actor] = await db.$queryRawUnsafe<ModerationActor[]>('SELECT s.id session_id,s.user_id,u.operator FROM "Session" s JOIN "User" u ON u.id=s.user_id WHERE s.token_hash=$1 AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp() AND u.disabled_at IS NULL', hashOpaqueToken(token));
  return actor ?? null;
}

export function moderationRoute(request: Request, action: ModerationAction) {
  return handleModerationRequest(request, action, { resolve: async (req) => {
    if (!readSessionToken(req.headers.get("cookie"))) return null;
    const { db } = getRuntime();
    const actor = await resolveModerationActor(db, req);
    return actor ? new ModerationService(db, actor) : null;
  } });
}
