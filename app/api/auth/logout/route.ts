import { NextRequest } from "next/server";
import { getAuthService } from "@/server/auth/runtime";
import { toNextResponse } from "@/server/auth/next-response";
import { handleLogout } from "@/server/auth/http";

export async function POST(request: NextRequest) {
  const service = getAuthService();
  return toNextResponse(await handleLogout({ service, cookieHeader: request.headers.get("cookie") }));
}
