import { NextRequest } from "next/server";
import { getAuthService } from "@/server/auth/runtime";
import { toNextResponse } from "@/server/auth/next-response";
import { handlePreferencesGet, handlePreferencesUpdate, resolveActorUserId } from "@/server/auth/http";

export async function GET(request: NextRequest) {
  const service = getAuthService();
  const ctx = { service, cookieHeader: request.headers.get("cookie") };
  const actorUserId = await resolveActorUserId(ctx);
  return toNextResponse(await handlePreferencesGet(ctx, actorUserId));
}

export async function PUT(request: NextRequest) {
  const service = getAuthService();
  const ctx = { service, cookieHeader: request.headers.get("cookie") };
  const actorUserId = await resolveActorUserId(ctx);
  const body = await request.json().catch(() => null);
  return toNextResponse(await handlePreferencesUpdate(ctx, actorUserId, body));
}
