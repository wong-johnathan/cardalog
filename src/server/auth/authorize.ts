import "server-only";

// Object-level authorization vocabulary (TECHNICAL_DESIGN §5, ADR-004).
// These are pure predicates consumed by domain services BEFORE any write; the
// database owner/party/operator gates remain the authoritative enforcement.
// A denied check yields zero writes and a generic error (no existence leak).

export type Actor = Readonly<{
  user_id: string;
  operator: boolean;
  email_verified: boolean;
}>;

export type OwnerResource = Readonly<{ owner_id: string }>;
export type PartyResource = Readonly<{ parties: readonly string[] }>;
export type OperatorResource = Readonly<{ needs_operator: boolean }>;

export const AuthorizationError = Object.freeze({
  UNAUTHENTICATED: "UNAUTHENTICATED",
  FORBIDDEN: "FORBIDDEN",
  VERIFICATION_REQUIRED: "VERIFICATION_REQUIRED",
} as const);
export type AuthorizationErrorCode = (typeof AuthorizationError)[keyof typeof AuthorizationError];

export class AuthorizationDenied extends Error {
  readonly code: AuthorizationErrorCode;
  constructor(code: AuthorizationErrorCode) {
    super(code);
    this.name = "AuthorizationDenied";
    this.code = code;
  }
}

export function requireActor(actor: Actor | null): Actor {
  if (!actor) throw new AuthorizationDenied(AuthorizationError.UNAUTHENTICATED);
  return actor;
}

// Owner-only: the actor owns the resource (own lots, finance, listings, etc).
export function requireOwner(actor: Actor | null, resource: OwnerResource): Actor {
  const a = requireActor(actor);
  if (a.user_id !== resource.owner_id) throw new AuthorizationDenied(AuthorizationError.FORBIDDEN);
  return a;
}

// Party-only: the actor participates in the resource (conversation/reservation).
export function requireParty(actor: Actor | null, resource: PartyResource): Actor {
  const a = requireActor(actor);
  if (!resource.parties.includes(a.user_id)) throw new AuthorizationDenied(AuthorizationError.FORBIDDEN);
  return a;
}

// Operator-only: report/moderation queue.
export function requireOperator(actor: Actor | null): Actor {
  const a = requireActor(actor);
  if (!a.operator) throw new AuthorizationDenied(AuthorizationError.FORBIDDEN);
  return a;
}

export function isOwner(actor: Actor | null, resource: OwnerResource): boolean {
  return actor !== null && actor.user_id === resource.owner_id;
}

export function isParty(actor: Actor | null, resource: PartyResource): boolean {
  return actor !== null && resource.parties.includes(actor.user_id);
}

export function isOperator(actor: Actor | null): boolean {
  return actor !== null && actor.operator;
}

// Verification gate (selling/sharing): a verified identity is required before
// the actor may sell or share. Google-linked accounts are verified by Google;
// password accounts become verified by consuming their VERIFY token.
export function requireVerified(actor: Actor | null): Actor {
  const a = requireActor(actor);
  if (!a.email_verified) throw new AuthorizationDenied(AuthorizationError.VERIFICATION_REQUIRED);
  return a;
}

export function isVerified(actor: Actor | null): boolean {
  return actor !== null && actor.email_verified;
}
