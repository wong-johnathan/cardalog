import { expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { handleCatalogueRequest } from "../../../src/server/catalogue/http";
import { handleAnalysisRequest } from "../../../src/server/ai/http";
import { SimulatedAnalysis } from "../../../src/server/ai/simulation";
import type { CatalogueReader } from "../../../src/server/catalogue/service";

it("catalogue transport rejects duplicate/private/unknown queries before opening a DB and maps missing detail to 404", async () => {
  const resolve = vi.fn(() => { throw new Error("DB_MUST_NOT_OPEN"); });
  for (const query of ["owner_id=private", "game=MTG&game=GA", "page=-1", "currency=EUR", "mana_value=2&bogus=1"]) {
    expect((await handleCatalogueRequest(new Request(`http://localhost/api/catalogue?${query}`), "BROWSE", resolve)).status).toBe(422);
  }
  expect(resolve).not.toHaveBeenCalled();
  const reader = { detail: async () => { throw new Error("NOT_FOUND"); } } as unknown as CatalogueReader;
  const missing = await handleCatalogueRequest(new Request("http://localhost/api/catalogue/cards/00000000-0000-4000-8000-000000000001"), "DETAIL", () => reader);
  expect(missing.status).toBe(404); expect(missing.headers.get("cache-control")).toBe("no-store");
});
it("analysis HTTP has no scenario/model/prompt seam, rejects cross-origin and bounds payloads", async () => {
  const service = new SimulatedAnalysis({ AI_MODE: "simulation" });
  const input = { fixture_id: "demo-mtg", revision: "1", game: "MTG", name: "<img src=x onerror=alert(1)>" };
  const request = (body: unknown, origin = "http://localhost") => new Request("http://localhost/api/analysis", { method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify(body) });
  for (const extra of [{ scenario: "success" }, { prompt: "secret" }, { provider: "live" }, { unit_cost_cents: "900" }, { profile: "PII" }]) expect((await handleAnalysisRequest(request({ ...input, ...extra }), service)).status).toBe(422);
  expect((await handleAnalysisRequest(request(input, "https://attacker.example"), service)).status).toBe(403);
  expect((await handleAnalysisRequest(request({ ...input, name: "x".repeat(5000) }), service)).status).toBe(422);
  const response = await handleAnalysisRequest(request(input), service);
  expect(response.status).toBe(200); expect(await response.text()).not.toMatch(/<img|onerror|generated_at|provider|model|unit_cost/);
});
