import { NextRequest } from "next/server";
import { getAuthService } from "@/server/auth/runtime";
import { handleSharingRead, handleSharingUpdate } from "@/server/sharing/http";
import { SharingReader } from "@/server/sharing/service";
import { getSharingDatabase } from "@/server/sharing/runtime";

export const dynamic = "force-dynamic";
export function GET(request: NextRequest) {
  return handleSharingRead(request, () => new SharingReader(getSharingDatabase()));
}
// Reuse the sole existing verified opt-in guarded writer and exact preferences
// DTO. No second source of consent; CSRF/origin/session/verification enforced.
export async function PUT(request: NextRequest) {
  return handleSharingUpdate(request, getAuthService());
}
