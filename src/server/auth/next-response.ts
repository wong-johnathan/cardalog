import "server-only";
import { NextResponse } from "next/server";
import type { HandlerResponse } from "./http";

// Converts a plain handler result into a NextResponse. Kept separate so the
// handler logic stays framework-free and directly testable.
export function toNextResponse(result: HandlerResponse): NextResponse {
  const response = NextResponse.json(result.body, {
    status: result.status,
    headers: { ...result.headers },
  });
  for (const cookie of result.setCookies) {
    response.headers.append("Set-Cookie", cookie);
  }
  return response;
}
