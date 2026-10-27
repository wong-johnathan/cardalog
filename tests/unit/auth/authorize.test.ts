import { describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import {
  requireOwner,
  requireParty,
  requireOperator,
  requireVerified,
  requireActor,
  isOwner,
  isParty,
  isOperator,
  isVerified,
  AuthorizationDenied,
} from "../../../src/server/auth/authorize";

const actorA = { user_id: "A", operator: false, email_verified: true };
const actorB = { user_id: "B", operator: false, email_verified: false };
const operator = { user_id: "O", operator: true, email_verified: true };

describe("object-level authorization predicates", () => {
  it("owner", () => {
    expect(isOwner(actorA, { owner_id: "A" })).toBe(true);
    expect(isOwner(actorA, { owner_id: "B" })).toBe(false);
    expect(() => requireOwner(actorB, { owner_id: "A" })).toThrow(AuthorizationDenied);
    expect(requireOwner(actorA, { owner_id: "A" }).user_id).toBe("A");
  });

  it("party", () => {
    expect(isParty(actorB, { parties: ["A", "B"] })).toBe(true);
    expect(isParty(actorB, { parties: ["A", "C"] })).toBe(false);
    expect(() => requireParty(actorB, { parties: ["A", "C"] })).toThrow(AuthorizationDenied);
  });

  it("operator", () => {
    expect(isOperator(operator)).toBe(true);
    expect(isOperator(actorA)).toBe(false);
    expect(() => requireOperator(actorA)).toThrow(AuthorizationDenied);
    expect(requireOperator(operator).user_id).toBe("O");
  });

  it("verification gate for selling/sharing", () => {
    expect(isVerified(actorA)).toBe(true);
    expect(isVerified(actorB)).toBe(false);
    expect(() => requireVerified(actorB)).toThrow(AuthorizationDenied);
    expect(requireVerified(actorA).user_id).toBe("A");
  });

  it("unauthenticated denies everything", () => {
    expect(() => requireActor(null)).toThrow(AuthorizationDenied);
    expect(() => requireOwner(null, { owner_id: "A" })).toThrow(AuthorizationDenied);
    expect(() => requireParty(null, { parties: ["A"] })).toThrow(AuthorizationDenied);
    expect(() => requireOperator(null)).toThrow(AuthorizationDenied);
    expect(() => requireVerified(null)).toThrow(AuthorizationDenied);
  });
});
