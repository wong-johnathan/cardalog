import { NextRequest } from "next/server";
import { getAuthService } from "@/server/auth/runtime";
import { toNextResponse } from "@/server/auth/next-response";
import { handleSession } from "@/server/auth/http";

export async function GET(request: NextRequest) {
  const service = getAuthService();
  return toNextResponse(await handleSession({ service, cookieHeader: request.headers.get("cookie") }));
}
