import { toNextResponse } from "@/server/auth/next-response";
import { handleGoogleStart } from "@/server/auth/http";

export async function GET() {
  return toNextResponse(await handleGoogleStart());
}
