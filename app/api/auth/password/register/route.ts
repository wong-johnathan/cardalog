import { NextRequest } from "next/server";
import { getAuthService } from "@/server/auth/runtime";
import { toNextResponse } from "@/server/auth/next-response";
import { handlePasswordRegister } from "@/server/auth/http";

export async function POST(request: NextRequest) {
  const service = getAuthService();
  const body = await request.json().catch(() => null);
  return toNextResponse(await handlePasswordRegister({ service, cookieHeader: request.headers.get("cookie") }, body));
}
