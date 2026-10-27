import { NextRequest } from "next/server";
import { getAuthService } from "@/server/auth/runtime";
import { toNextResponse } from "@/server/auth/next-response";
import { handlePasswordLogin } from "@/server/auth/http";

export async function POST(request: NextRequest) {
  const service = getAuthService();
  const body = await request.json().catch(() => null);
  return toNextResponse(await handlePasswordLogin({ service, cookieHeader: request.headers.get("cookie") }, body));
}
