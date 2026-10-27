import "server-only";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../generated/prisma/client";
import { readSessionToken } from "../auth/cookie";
import { hashOpaqueToken } from "../auth/token";
import { MessagesService, type MessagesActor } from "./service";
import { handleMessagesRequest, type MessagesAction } from "./http";

let runtime: { db: PrismaClient } | undefined;
export function getRuntime() {
  if (runtime) return runtime;
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("MESSAGES_RUNTIME_REQUIRED");
  runtime = { db: new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) }) };
  return runtime;
}

export async function resolveMessagesActor(db: PrismaClient, request: Request): Promise<MessagesActor | null> {
  const token = readSessionToken(request.headers.get("cookie"));
  if (!token) return null;
  const [actor] = await db.$queryRawUnsafe<MessagesActor[]>('SELECT s.id session_id,s.user_id FROM "Session" s JOIN "User" u ON u.id=s.user_id WHERE s.token_hash=$1 AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp() AND u.disabled_at IS NULL', hashOpaqueToken(token));
  return actor ?? null;
}

export function messagesRoute(request: Request, action: MessagesAction) {
  return handleMessagesRequest(request, action, { resolve: async (req) => {
    if (!readSessionToken(req.headers.get("cookie"))) return null;
    const { db } = getRuntime();
    const actor = await resolveMessagesActor(db, req);
    return actor ? new MessagesService(db, actor) : null;
  } });
}
