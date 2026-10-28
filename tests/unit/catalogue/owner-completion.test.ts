import { expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { handleOwnerCompletionRequest, type OwnerCompletionReader } from "../../../src/server/catalogue/owner-completion";
import { OwnerCompletionOptionsSchema } from "../../../src/contracts/owner-completion";
import { GET } from "../../../app/api/catalogue/sets/[identity]/owner-completion/route";

it("denies anonymous production GET without database or inventory keys", async () => {
  const old = process.env.DATABASE_URL;
  delete process.env.DATABASE_URL;
  try {
    const response = await GET(new Request("http://localhost/api/catalogue/sets/MTG%3ADEMO-MTG/owner-completion"));
    expect(response.status).toBe(401);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("x-robots-tag")).toBe("noindex, nofollow");
  } finally { if (old !== undefined) process.env.DATABASE_URL = old; }
});

it("fails closed on ownership read failure and never serializes SQL/private diagnostics or zero holdings", async () => {
  const reader = { read: vi.fn().mockRejectedValue(new Error('SELECT private_cost FROM Lot: PRIVATE_SENTINEL')) } as unknown as OwnerCompletionReader;
  const response = await handleOwnerCompletionRequest(new Request("http://localhost/api/catalogue/sets/MTG%3ADEMO-MTG/owner-completion"), async () => reader);
  expect(response.status).toBe(503);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(await response.json()).toEqual({ ok: false, error: { code: "UNAVAILABLE" } });
});

it("defaults to printing groups with promos excluded and rejects unsupported input rather than inventing rules", () => {
  expect(OwnerCompletionOptionsSchema.parse({})).toEqual({ mode: "PRINTINGS", include_promos: false });
  for (const input of [{ mode: "NORMAL_ONLY" }, { include_promos: "true" }, { owner_id: "stranger" }]) expect(() => OwnerCompletionOptionsSchema.parse(input)).toThrow();
});
