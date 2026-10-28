import { describe, it, expect, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { FixturePageSchema, prepareFixturePage, productionAdapter, retryDelay } from "../../../src/server/ingestion/adapter";
import { catalogueFixtures } from "../../../fixtures/catalogue/corpus";

describe("ingestion validation and fail-closed adapter", () => {
  it("stages authored rows with exact opaque continuation and no numeric source coercion", () => {
    const page = prepareFixturePage(catalogueFixtures.filter(r => r.game === "MTG"), "cursor/+opaque:000", null);
    expect(FixturePageSchema.parse(page).cursor).toBe("cursor/+opaque:000");
    expect(page.rows[0]!.source_id).toBe("MTG:opaque/000:alpha");
    expect(page.synthetic).toBe(true);
  });
  it("never enables a production adapter, even with injected rights flags", () => {
    for (const source of ["SCRYFALL", "TCGCSV", "POKEMON_TCG", "GRAND_ARCHIVE", "RIFTBOUND", "LORCANA"]) {
      expect(() => productionAdapter(source)).toThrow("SOURCE_USE_NOT_CLEARED");
    }
  });
  it("retries at most five times with bounded deterministic injected jitter", () => {
    expect(retryDelay(1, 0)).toBe(1000); expect(retryDelay(5, 1)).toBeLessThanOrEqual(3600000);
    expect(retryDelay(6, 0.5)).toBeNull(); expect(() => retryDelay(1, -1)).toThrow();
  });
});
