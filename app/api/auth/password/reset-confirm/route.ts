import { NextRequest } from "next/server";
import { getAuthService } from "@/server/auth/runtime";
import { toNextResponse, contextFromRequest } from "@/server/auth/next-response";
import { handlePasswordResetConfirm } from "@/server/auth/http";

export async function POST(request: NextRequest) {
  const service = getAuthService();
  const body = await request.json().catch(() => null);
  return toNextResponse(await handlePasswordResetConfirm(contextFromRequest(service, request), body));
}
