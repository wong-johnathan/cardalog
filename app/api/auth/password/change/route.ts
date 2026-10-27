import { NextRequest } from "next/server";
import { getAuthService } from "@/server/auth/runtime";
import { toNextResponse } from "@/server/auth/next-response";
import { handlePasswordChange, resolveActorUserId } from "@/server/auth/http";

export async function POST(request: NextRequest) {
  const service = getAuthService();
  const body = await request.json().catch(() => null);
  const ctx = { service, cookieHeader: request.headers.get("cookie") };
  const actorUserId = await resolveActorUserId(ctx);
  return toNextResponse(await handlePasswordChange(ctx, body, actorUserId));
}
