import { NextRequest } from "next/server";
import { getAuthService } from "@/server/auth/runtime";
import { toNextResponse, contextFromRequest } from "@/server/auth/next-response";
import { handlePreferencesGet, handlePreferencesUpdate } from "@/server/auth/http";

export async function GET(request: NextRequest) {
  const service = getAuthService();
  return toNextResponse(await handlePreferencesGet(contextFromRequest(service, request)));
}

export async function PUT(request: NextRequest) {
  const service = getAuthService();
  const body = await request.json().catch(() => null);
  return toNextResponse(await handlePreferencesUpdate(contextFromRequest(service, request), body));
}
