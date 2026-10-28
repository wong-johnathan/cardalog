import { describe, expect, test, vi } from "vitest";
import { AuthorizationDenied, AuthorizationError } from "../../../src/server/auth/authorize";
import { handleListingsRequest } from "../../../src/server/listings/http";
import type { ListingsService } from "../../../src/server/listings/service";

vi.mock("server-only", () => ({}));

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
