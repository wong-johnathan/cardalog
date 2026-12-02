// Browser-safe, explicit game navigation. A scope is always serialized from a
// validated game code, never from an arbitrary return URL or filter string.
import { activeGameFromSlug, gameSlugFromCode, isActiveGameCode, isGameCode, type GameCode } from "../../games";

export type GameScope = GameCode | "ALL";
export type GameSection = "/catalogue" | "/sets" | "/prices/movers" | "/collection" | "/marketplace";

export function gameScopeFromQuery(value: string | string[] | undefined): GameScope | undefined {
  if (value === undefined || value === "ALL") return "ALL";
  return typeof value === "string" && isGameCode(value) ? value : undefined;
}

export function gameSectionHref(section: GameSection, game: GameScope): string {
  return game === "ALL" ? section : `${section}?game=${encodeURIComponent(game)}`;
}

export function gameWorkspaceHref(game: GameCode): string {
  return isActiveGameCode(game) ? `/games/${gameSlugFromCode(game)}` : gameSectionHref("/catalogue", game);
}

export function currentGameSection(pathname: string): GameSection | undefined {
  if (pathname === "/collection") return "/collection";
  if (pathname === "/marketplace" || pathname.startsWith("/marketplace/")) return "/marketplace";
  if (pathname === "/catalogue" || pathname.startsWith("/cards/")) return "/catalogue";
  if (pathname === "/sets" || pathname.startsWith("/sets/")) return "/sets";
  if (pathname === "/prices/movers") return "/prices/movers";
  return undefined;
}

export function gameScopeFromLocation(pathname: string, search: string): GameScope {
  const match = /^\/games\/([^/]+)\/?$/.exec(pathname);
  if (match) return activeGameFromSlug(match[1]!) ?? "ALL";
  // A set's identity itself carries its game. Never let query-string context
  // switch a detail page to a game different from that identity.
  if (pathname.startsWith("/sets/")) {
    try {
      const code = decodeURIComponent(pathname.slice("/sets/".length)).split(":")[0];
      return isGameCode(code) ? code : "ALL";
    } catch {
      return "ALL";
    }
  }
  if (!currentGameSection(pathname)) return "ALL";
  const params = new URLSearchParams(search).getAll("game");
  if (params.length > 1) return "ALL";
  return gameScopeFromQuery(params[0]) ?? "ALL";
}

export const GAME_CONTEXT_EVENT = "cardalog-game-context-changed";
