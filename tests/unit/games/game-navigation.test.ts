import { describe, expect, it } from "vitest";
import { ACTIVE_GAME_CODES, GAME_REGISTRY } from "../../../src/games";
import {
  currentGameSection,
  gameScopeFromLocation,
  gameScopeFromQuery,
  gameSectionHref,
  gameWorkspaceHref,
} from "../../../src/components/shell/game-navigation";
import { safeReturn } from "../../../src/components/shell/safe-return";

describe("workspace navigation", () => {
  it("offers exactly the four active game entry points and preserves each scope across sections", () => {
    expect(ACTIVE_GAME_CODES).toEqual(["RIFTBOUND", "POKEMON", "LORCANA", "MTG"]);
    for (const code of ACTIVE_GAME_CODES) {
      const workspace = gameWorkspaceHref(code);
      expect(workspace).toBe(`/games/${GAME_REGISTRY[code].slug}`);
      expect(gameScopeFromLocation(workspace, "")).toBe(code);
      for (const section of ["/catalogue", "/sets", "/prices/movers", "/collection", "/marketplace"] as const) {
        const url = new URL(gameSectionHref(section, code), "http://localhost");
        expect(currentGameSection(url.pathname)).toBe(section);
        expect(gameScopeFromLocation(url.pathname, url.search)).toBe(code);
      }
    }
  });

  it("keeps legacy GA records navigable through the existing catalogue while not creating a fifth active workspace", () => {
    expect(gameWorkspaceHref("GA")).toBe("/catalogue?game=GA");
    expect(gameScopeFromQuery("GA")).toBe("GA");
  });

  it("rejects invalid and duplicated game queries and keeps the aggregate routes as before", () => {
    expect(gameSectionHref("/collection", "ALL")).toBe("/collection");
    expect(gameScopeFromQuery(undefined)).toBe("ALL");
    expect(gameScopeFromQuery("ALL")).toBe("ALL");
    expect(gameScopeFromQuery(["POKEMON", "MTG"])).toBeUndefined();
    expect(gameScopeFromQuery("pokemon")).toBeUndefined();
    expect(gameScopeFromLocation("/catalogue", "?game=POKEMON&game=MTG")).toBe("ALL");
    expect(gameScopeFromLocation("/sets/LORCANA%3ATEST", "?game=MTG")).toBe("LORCANA");
    expect(gameScopeFromLocation("/sets/%", "")).toBe("ALL");
  });

  it("retains only public game scope on allowlisted auth-return routes", () => {
    for (const path of ["/collection?game=POKEMON", "/marketplace?game=MTG", "/catalogue?game=RIFTBOUND"]) {
      expect(safeReturn(path)).toBe(path);
    }
    for (const path of [
      "/collection?game=POKEMON&variant_id=private",
      "/collection?game=MTG&game=POKEMON",
      "/collection?game=%4dTG",
      "/collection?game=UNKNOWN",
      "/collection?game=MTG\n",
      "/account?game=MTG",
      "/marketplace/sell?game=MTG",
      "/collection?game=MTG#draft",
      "//evil.example/collection?game=MTG",
    ]) expect(safeReturn(path)).toBe("/catalogue");
  });
});
