import "server-only";
import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import type { HandlerResponse, HandlerContext } from "./http";
import type { AuthService } from "./service";
import { CSRF_HEADER_NAME } from "./csrf";
import { isSameOriginMutation } from "../http/same-origin";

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

// Build the handler context from a NextRequest, extracting the same-origin /
// CSRF inputs the mutation guard needs. ownOrigin is the request's own origin
// (scheme://host) so a cross-site Origin header can never match it.
export function contextFromRequest(service: AuthService, request: NextRequest): HandlerContext {
  return {
    service,
    cookieHeader: request.headers.get("cookie"),
    origin: request.headers.get("origin"),
    secFetchSite: request.headers.get("sec-fetch-site"),
    contentType: request.headers.get("content-type"),
    csrfHeader: request.headers.get(CSRF_HEADER_NAME),
    // Reuse the accepted server-configured authority check behind Compose and
    // HTTPS proxies; arbitrary forwarded scheme/host headers confer no trust.
    ownOrigin: process.env.CARDALOG_TRUSTED_ORIGIN
      ? (isSameOriginMutation(request) ? process.env.CARDALOG_TRUSTED_ORIGIN : null)
      : new URL(request.url).origin,
  };
}
