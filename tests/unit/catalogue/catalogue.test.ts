import { describe, expect, it, vi, afterEach } from "vitest";
vi.mock("server-only", () => ({}));
import { CatalogueQuerySchema, normalizeCatalogueQuery } from "../../../src/contracts/catalogue";
import { browseCatalogue, publicCard } from "../../../src/server/catalogue/projection";
import { catalogueFixtures } from "../../../fixtures/catalogue/corpus";
import { priceHistory, rankMovers, setCompletion } from "../../../src/server/insights/models";
import { SimulatedAnalysis } from "../../../src/server/ai/simulation";

afterEach(() => vi.unstubAllGlobals());
describe("catalogue fixtures and predicates", () => {
  it("contains each game, languages, finishes and both faces without provider claims", () => {
    expect(new Set(catalogueFixtures.map(r => r.game)).size).toBe(5);
    expect(catalogueFixtures.some(r => r.faces.length === 2)).toBe(true);
    expect(catalogueFixtures.every(r => r.source.startsWith("SYNTHETIC"))).toBe(true);
  });
  it("filters common and game-specific fields, rejects unknown keys and clears incompatible facets explicitly", () => {
    const all = browseCatalogue(catalogueFixtures, {});
    expect(all.total).toBe(catalogueFixtures.length);
    const mtg = browseCatalogue(catalogueFixtures, { game: "MTG", color: "BLUE", rarity: "RARE" });
    expect(mtg.total).toBeGreaterThan(0);
    expect(mtg.rows.every(r => r.game === "MTG" && r.attributes.color === "BLUE")).toBe(true);
    expect(CatalogueQuerySchema.safeParse({ owner_id: "secret" }).success).toBe(false);
    expect(normalizeCatalogueQuery({ game: "POKEMON", color: "BLUE" }).cleared_facets).toEqual(["color"]);
  });
  it("sorts with stable identity ties and pages without duplicates or gaps", () => {
    const all = browseCatalogue(catalogueFixtures, { sort: "name", page_size: 100 });
    const paged = Array.from({ length: Math.ceil(all.total / 3) }, (_, i) => browseCatalogue(catalogueFixtures, { sort: "name", page_size: 3, page: i + 1 }).rows).flat();
    expect(paged.map(r => r.id)).toEqual(all.rows.map(r => r.id));
    expect(browseCatalogue(catalogueFixtures, { q: "not-a-real-fixture" }).total).toBe(0);
  });
  it("allowlists public fields, never copying private or unknown attributes", () => {
    const projected = publicCard({ ...catalogueFixtures[0]!, unit_cost_cents: "secret", attributes: { ...catalogueFixtures[0]!.attributes, owner_email: "private" } });
    expect(JSON.stringify(projected)).not.toMatch(/secret|private|owner_email|unit_cost/);
    expect(projected.art).toEqual({ url: null, reason: "ART_UNAVAILABLE" });
  });
});
const point = (as_of: string, value_cents: string | null, extra = {}) => ({ source: "SYNTHETIC:v1", currency: "USD", quote_type: "SNAPSHOT", source_scope: "FINISH", as_of, value_cents, ...extra });
describe("honest insight models", () => {
  it("retains missing days and semantic/currency gaps without interpolation", () => {
    const result = priceHistory([point("2026-01-01T00:00:00Z", "100"), point("2026-01-03T00:00:00Z", "200"), point("2026-01-04T00:00:00Z", "300", { currency: "EUR" })], "2026-01-01", "2026-01-04");
    expect(result.map(p => p.reason)).toEqual([null, "MISSING_DAY", null, "NON_USD"]);
    expect(result[1]!.points).toEqual([]);
  });
  it("ranks comparable USD only, excluding zero, missing, future and changed semantics", () => {
    const start = point("2026-01-01T00:00:00Z", "100");
    const end = point("2026-01-02T00:00:00Z", "150");
    const result = rankMovers([
      { id: "a", baseline: start, current: end }, { id: "b", baseline: { ...start, value_cents: "0" }, current: end },
      { id: "c", baseline: start, current: { ...end, source: "OTHER" } }, { id: "d", baseline: null, current: end },
    ], "2026-01-01T00:00:00Z", "2026-01-02T00:00:00Z");
    expect(result.rows).toEqual([expect.objectContaining({ id: "a", delta_cents: "50", percent_basis_points: "5000" })]);
    expect(result.excluded.map(r => r.reason)).toEqual(["ZERO_BASELINE", "INCOMPARABLE", "MISSING_BASELINE"]);
  });
  it("counts exact denominator and missing prices separately without using cost", () => {
    const targets = Array.from({ length: 10 }, (_, i) => ({ id: String(i), printing_id: String(i), language: "en", is_promo: false, finish: "NORMAL", reference_cents: i === 9 ? null : "100" }));
    const result = setCompletion(targets, Object.fromEntries(targets.slice(0, 6).map(r => [r.id, 2])), { mode: "PRINTINGS", include_promos: false });
    expect(result).toMatchObject({ owned_targets: 6, denominator: 10, percent_basis_points: "6000", known_missing_subtotal: { amount_cents: "300", currency: "USD" }, missing_price_targets: 1 });
    expect(result.missing.map(r => r.id)).toEqual(["6", "7", "8", "9"]);
  });
});
describe("simulation-only AI", () => {
  const input = { fixture_id: "demo-mtg", revision: "1", game: "MTG", name: "Demo <script>alert(1)</script>" };
  it.each(["simulation", "off", "live", "", "SIMULATION"])("zero calls with injected credentials in %s", mode => {
    const outbound = vi.fn(() => { throw new Error("OUTBOUND_FORBIDDEN"); }); vi.stubGlobal("fetch", outbound);
    const service = new SimulatedAnalysis({ AI_MODE: mode, OPENAI_API_KEY: "injected-free-test-key" });
    for (const scenario of ["success", "timeout", "rate-limit", "invalid-output", "unavailable"] as const) {
      const response = service.read(input, scenario);
      expect(response.mode).toBe("simulated"); expect(response.disclaimer).toContain("not live-generated");
      expect(JSON.stringify(response)).not.toMatch(/provider|generated_at|model|injected-free/);
      if (mode !== "simulation") expect(response.state).toBe("off");
    }
    expect(outbound).not.toHaveBeenCalled();
  });
  it("deterministic authored success, explicit cache and separately retained failure", () => {
    const a = new SimulatedAnalysis({ AI_MODE: "simulation" }); const b = new SimulatedAnalysis({ AI_MODE: "simulation" });
    const first = a.read(input); expect(first).toEqual(b.read(input));
    expect(first.result?.text).not.toContain("<script>");
    expect(a.read(input).state).toBe("cached");
    const fail = a.read(input, "timeout"); expect(fail.state).toBe("failure"); expect(fail.result).toBeNull(); expect(fail.previous_success).toEqual(first.result);
    expect(a.read({ ...input, fixture_id: "unknown" }).state).toBe("unavailable");
  });
  it("rejects PII, prompt, owner data and arbitrary revisions", () => {
    const service = new SimulatedAnalysis({ AI_MODE: "simulation" });
    expect(() => service.read({ ...input, note: "PII", unit_cost_cents: "5" })).toThrow();
    expect(service.read({ ...input, revision: "999" }).state).toBe("unavailable");
  });
});
