import { describe, expect, it } from "vitest";
import {
  ACTIVE_GAME_CODES, GAME_CODES, GAME_FACETS, GAME_FACET_KEYS, GAME_LABELS, GAME_REGISTRY,
  activeGameFromSlug, gameCodeFromSlug, gameSlugFromCode, isActiveGameCode, isGameCode,
} from "../../../src/games";
import { GameSchema } from "../../../src/contracts/common";
import { catalogueFacets, normalizeCatalogueQuery } from "../../../src/contracts/catalogue";
import { gameFacets, queryFromRecord } from "../../../src/components/catalogue/query";

describe("multi-game registry", () => {
  it("lists just four active workspaces while retaining every persisted identity", () => {
    expect(ACTIVE_GAME_CODES).toEqual(["RIFTBOUND", "POKEMON", "LORCANA", "MTG"]);
    expect(GAME_CODES).toEqual(GameSchema.options);
    expect(Object.keys(GAME_REGISTRY)).toEqual(GAME_CODES);
    expect(GAME_REGISTRY.GA.status).toBe("legacy");
    expect(isGameCode("GA")).toBe(true);
    expect(isActiveGameCode("GA")).toBe(false);
    for (const code of ACTIVE_GAME_CODES) {
      expect(GAME_REGISTRY[code].status).toBe("active");
      expect(GAME_REGISTRY[code].code).toBe(code);
      expect(GAME_LABELS[code]).toBe(GAME_REGISTRY[code].label);
      expect(isActiveGameCode(code)).toBe(true);
    }
  });

  it("maps exact unambiguous slugs and rejects invalid or inactive workspaces", () => {
    expect(new Set(GAME_CODES.map(gameSlugFromCode)).size).toBe(GAME_CODES.length);
    for (const code of GAME_CODES) expect(gameCodeFromSlug(gameSlugFromCode(code))).toBe(code);
    for (const code of ACTIVE_GAME_CODES) expect(activeGameFromSlug(gameSlugFromCode(code))).toBe(code);
    expect(gameCodeFromSlug("grand-archive")).toBe("GA");
    expect(activeGameFromSlug("grand-archive")).toBeUndefined();
    for (const invalid of ["unknown", "MTG", "all", "", "../mtg", " mtg"]) {
      expect(activeGameFromSlug(invalid)).toBeUndefined();
      expect(gameCodeFromSlug(invalid)).toBeUndefined();
    }
    expect(isGameCode("ALL")).toBe(false);
  });

  it("uses a single facet registry for browser and server validation without leakage", () => {
    expect(catalogueFacets).toBe(GAME_FACETS);
    expect(GAME_FACET_KEYS).toEqual(["color", "mana_value", "element", "stage", "level", "domain", "energy", "ink", "inkable"]);
    for (const game of GAME_CODES) {
      expect(gameFacets(game)).toEqual(GAME_REGISTRY[game].facets);
      const result = normalizeCatalogueQuery({
        game, color: "V", mana_value: "1", element: "V", stage: "1", level: "1",
        domain: "V", energy: "1", ink: "V", inkable: "true",
      });
      const supported = new Set<string>(GAME_REGISTRY[game].facets);
      expect(result.cleared_facets).toEqual(GAME_FACET_KEYS.filter(key => !supported.has(key)));
      for (const key of GAME_FACET_KEYS) {
        expect(Object.hasOwn(result.query, key)).toBe(supported.has(key));
      }
      expect(queryFromRecord({ game }).game).toBe(game);
    }
  });

  it("exposes candidate metadata without claiming provider clearance", () => {
    for (const game of ACTIVE_GAME_CODES) {
      expect(GAME_REGISTRY[game].providers.length).toBeGreaterThan(0);
      for (const provider of GAME_REGISTRY[game].providers) {
        expect(provider.clearance).toBe("UNVERIFIED");
        expect(provider.documentation).toMatch(/^https:\/\//);
      }
    }
    expect(GAME_REGISTRY.GA.providers).toEqual([]);
  });
});
