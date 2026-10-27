import { toNextResponse } from "@/server/auth/next-response";
import { handleGoogleCallback } from "@/server/auth/http";

export async function GET() {
  return toNextResponse(await handleGoogleCallback());
}
