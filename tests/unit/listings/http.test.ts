import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { AuthorizationDenied, AuthorizationError } from "../../../src/server/auth/authorize";
import { handleListingsRequest } from "../../../src/server/listings/http";
import type { ListingsService } from "../../../src/server/listings/service";

vi.mock("server-only", () => ({}));
beforeEach(() => vi.stubEnv("CARDALOG_TRUSTED_ORIGIN", "http://localhost"));
afterEach(() => vi.unstubAllEnvs());

const request = () => new Request("http://localhost/api/listings", {
  method: "POST",
  headers: { "content-type": "application/json", origin: "http://localhost", "sec-fetch-site": "same-origin" },
  body: JSON.stringify({
    variant_id: "00000000-0000-4000-8000-000000000001",
    condition: "NM",
    quantity: 1,
    unit_price_cents: "100",
    expected_stock_version: 0,
    idempotency_key: "verified-route-contract",
  }),
});

const serviceThrowing = (error: Error) => ({
  create: async () => { throw error; },
}) as unknown as ListingsService;

describe("listings HTTP authorization contract", () => {
  test("uses the incoming Host authority when Next's built request URL omits its port", async () => {
    vi.stubEnv("CARDALOG_TRUSTED_ORIGIN", "http://localhost:3123");
    const original = request();
    const headers = new Headers(original.headers);
    headers.set("host", "localhost:3123");
    headers.set("origin", "http://localhost:3123");
    const built = new Request(original, { headers });
    const resolve = vi.fn(async () => serviceThrowing(new Error("VERIFICATION_REQUIRED")));
    const response = await handleListingsRequest(built, "CREATE", { resolve });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ ok: false, error: { code: "VERIFICATION_REQUIRED" } });
    expect(resolve).toHaveBeenCalledOnce();
  });

  test.each([
    { origin: "http://localhost:3124" },
    { origin: "https://localhost:3123" },
    { origin: "null" },
    { origin: "http://attacker.invalid" },
    { origin: "http://localhost:3123", "sec-fetch-site": "cross-site" },
    { host: "localhost:3123@attacker.invalid", origin: "http://attacker.invalid" },
    { host: "localhost:3123/path", origin: "http://localhost:3123" },
    { origin: "https://attacker.invalid", "x-forwarded-host": "attacker.invalid", "x-forwarded-proto": "https" },
  ])("rejects mismatched/malformed authority and cross-site metadata: %j", async (overrides) => {
    vi.stubEnv("CARDALOG_TRUSTED_ORIGIN", "http://localhost:3123");
    const headers = new Headers({ "content-type": "application/json", host: "localhost:3123", ...overrides });
    const resolve = vi.fn(async () => serviceThrowing(new Error("VERIFICATION_REQUIRED")));
    const response = await handleListingsRequest(new Request(request(), { headers }), "CREATE", { resolve });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ ok: false, error: { code: "FORBIDDEN" } });
    expect(resolve).not.toHaveBeenCalled();
  });

  test("maps the typed seller verification denial to VERIFICATION_REQUIRED", async () => {
    const response = await handleListingsRequest(request(), "CREATE", {
      resolve: async () => serviceThrowing(new AuthorizationDenied(AuthorizationError.VERIFICATION_REQUIRED)),
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ ok: false, error: { code: "VERIFICATION_REQUIRED" } });
  });

  test("maps a bundled structural verification denial without relying on instanceof identity", async () => {
    const bundled = Object.assign(new Error("FORBIDDEN"), { code: AuthorizationError.VERIFICATION_REQUIRED });
    const response = await handleListingsRequest(request(), "CREATE", {
      resolve: async () => serviceThrowing(bundled),
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ ok: false, error: { code: "VERIFICATION_REQUIRED" } });
  });

  test("maps a bundled structural verification message without relying on instanceof identity", async () => {
    const bundled = Object.assign(Object.create(null) as object, { message: "VERIFICATION_REQUIRED" }) as Error;
    const response = await handleListingsRequest(request(), "CREATE", {
      resolve: async () => serviceThrowing(bundled),
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ ok: false, error: { code: "VERIFICATION_REQUIRED" } });
  });

  test("preserves generic authorization denials as FORBIDDEN", async () => {
    const response = await handleListingsRequest(request(), "CREATE", {
      resolve: async () => serviceThrowing(new Error("FORBIDDEN")),
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ ok: false, error: { code: "FORBIDDEN" } });
  });
});

describe("game-scoped seller listing reads", () => {
  test("selects the owner-specific game read instead of aggregating", async () => {
    const readSeller = vi.fn(async () => []);
    const readSellerForGame = vi.fn(async () => []);
    const resolve = async () => ({ readSeller, readSellerForGame }) as unknown as ListingsService;
    let response = await handleListingsRequest(new Request("http://localhost/api/listings?game=RIFTBOUND"), "LIST", { resolve });
    expect(response.status).toBe(200);
    expect(readSellerForGame).toHaveBeenCalledWith("RIFTBOUND");
    expect(readSeller).not.toHaveBeenCalled();
    response = await handleListingsRequest(new Request("http://localhost/api/listings?game=ALL"), "LIST", { resolve });
    expect(response.status).toBe(200);
    expect(readSeller).toHaveBeenCalledOnce();
  });

  test.each(["game=", "game=UNKNOWN", "game=MTG&game=POKEMON", "owner=another-owner"])("rejects invalid scope %s without reading listings", async (query) => {
    const readSeller = vi.fn(async () => []);
    const readSellerForGame = vi.fn(async () => []);
    const resolve = async () => ({ readSeller, readSellerForGame }) as unknown as ListingsService;
    const response = await handleListingsRequest(new Request("http://localhost/api/listings?" + query), "LIST", { resolve });
    expect(response.status).toBe(422);
    expect(readSeller).not.toHaveBeenCalled();
    expect(readSellerForGame).not.toHaveBeenCalled();
  });
});
