import "server-only";
import { randomBytes } from "node:crypto";
import { constantTimeEqual } from "./token";

// Google OIDC policy (ADR-004). This module performs protocol-shape work only:
// state/CSRF generation, authorization URL construction, state validation and
// a clearly-labelled no-network exchange stub. It NEVER performs live OAuth
// network authorization: actual Google smoke remains BLOCKED until an
// authorized client/redirect environment is supplied (never a fake pass).

export type OidcConfig = Readonly<{
  clientId?: string | undefined;
  clientSecret?: string | undefined;
  redirectUri?: string | undefined;
  authorizationEndpoint?: string;
  tokenEndpoint?: string;
}>;

export const GOOGLE_AUTHORIZATION_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";
export const GOOGLE_TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";

export function generateOidcState(bytes = 32): string {
  return randomBytes(bytes).toString("hex");
}

export function isOidcConfigured(config: OidcConfig): boolean {
  return Boolean(config.clientId && config.clientSecret && config.redirectUri);
}

// Builds the provider authorization URL. Local protocol-shape evidence only;
// constructing this string proves nothing about a real Google handshake.
export function buildAuthorizationUrl(config: OidcConfig, state: string): string {
  const endpoint = config.authorizationEndpoint ?? GOOGLE_AUTHORIZATION_ENDPOINT;
  const params = new URLSearchParams({
    client_id: config.clientId ?? "",
    redirect_uri: config.redirectUri ?? "",
    response_type: "code",
    scope: "openid email profile",
    state,
  });
  return `${endpoint}?${params.toString()}`;
}

export function validateOidcState(expected: string, received: string): boolean {
  return constantTimeEqual(expected, received);
}

export type OidcExchangeResult =
  | Readonly<{ status: "NOT_CONFIGURED"; reason: string }>
  | Readonly<{ status: "STUB_NO_NETWORK"; reason: string }>;

// Clearly-labelled stub: performs zero network I/O. Live token exchange is not
// authorized in this environment and must never be silently attempted.
export function exchangeAuthorizationCodeStub(): OidcExchangeResult {
  return {
    status: "STUB_NO_NETWORK",
    reason: "Local OIDC protocol stub only; live Google token exchange is BLOCKED without an authorized client/environment.",
  };
}
