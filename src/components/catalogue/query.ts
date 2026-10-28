// Browser-safe query serialization for the public catalogue view. The server
// read model (normalizeCatalogueQuery) is authoritative for validation and
// incompatible-facet clearing; the client only serializes committed state and
// renders the authoritative normalized query returned by the API.

import type { CatalogueQuery } from "../../contracts/catalogue";
import { catalogueFacets } from "../../contracts/catalogue";

export const COMMON_FACETS = ["set", "rarity", "type", "finish", "language"] as const;
export const GAME_FACET_KEYS = [
  "color", "mana_value", "element", "stage", "level", "domain", "energy", "ink", "inkable",
] as const;

export const SORTS: ReadonlyArray<readonly [string, string]> = [
  ["name", "Name (A–Z)"],
  ["name_desc", "Name (Z–A)"],
  ["relevance", "Relevance"],
  ["release_desc", "Newest release"],
  ["collector_number", "Collector number"],
];

export type ViewQuery = Readonly<{
  game: "ALL" | "MTG" | "POKEMON" | "GA" | "RIFTBOUND" | "LORCANA";
  q: string;
  sort: string;
  page: number;
  page_size: number;
  facets: Readonly<Record<string, string>>;
}>;

export function defaultSort(q: string): string {
  return q ? "relevance" : "name";
}

export function defaultQuery(q = ""): ViewQuery {
  return { game: "ALL", q, sort: defaultSort(q), page: 1, page_size: 24, facets: {} };
}

export function queryFromRecord(input: Readonly<Record<string, string | string[] | undefined>>): ViewQuery {
  const one = (value: string | string[] | undefined): string | undefined =>
    typeof value === "string" ? value : Array.isArray(value) ? value[0] : undefined;
  const game = one(input.game);
  const normalizedGame = game === "ALL" || game === "MTG" || game === "POKEMON" || game === "GA" || game === "RIFTBOUND" || game === "LORCANA" ? game : "ALL";
  const q = one(input.q) ?? "";
  const sort = one(input.sort);
  const pageRaw = one(input.page);
  const page = pageRaw && /^[1-9][0-9]*$/.test(pageRaw) ? Number(pageRaw) : 1;
  const facets: Record<string, string> = {};
  for (const key of [...COMMON_FACETS, ...GAME_FACET_KEYS]) {
    const value = one(input[key]);
    if (value !== undefined && value !== "") facets[key] = value;
  }
  return { game: normalizedGame, q, sort: sort ?? defaultSort(q), page, page_size: 24, facets };
}

// Serialize a committed view to query-string form for the reloadable URL.
export function serializeQuery(query: ViewQuery): string {
  const params = new URLSearchParams();
  params.set("game", query.game);
  if (query.q) params.set("q", query.q);
  if (query.sort) params.set("sort", query.sort);
  if (query.page !== 1) params.set("page", String(query.page));
  for (const [key, value] of Object.entries(query.facets)) params.set(key, value);
  return params.toString();
}

// Build the server API query from committed view state. Explicit game=ALL is
// retained so a reset is distinguishable from an absent preference.
export function toApiParams(query: ViewQuery): URLSearchParams {
  const params = new URLSearchParams();
  params.set("game", query.game);
  if (query.q) params.set("q", query.q);
  if (query.sort) params.set("sort", query.sort);
  params.set("page", String(query.page));
  params.set("page_size", String(query.page_size));
  for (const [key, value] of Object.entries(query.facets)) params.set(key, value);
  return params;
}

// Apply an authoritative normalized server query back onto view state so that
// incompatible facets cleared by the server disappear from the UI too.
export function viewFromNormalized(parsed: CatalogueQuery, q = ""): ViewQuery {
  const facets: Record<string, string> = {};
  for (const key of [...COMMON_FACETS, ...GAME_FACET_KEYS]) {
    const value = (parsed as Record<string, unknown>)[key];
    if (typeof value === "string" && value !== "") facets[key] = value;
  }
  return {
    game: parsed.game,
    q: parsed.q ?? q,
    sort: parsed.sort ?? defaultSort(parsed.q ?? q),
    page: parsed.page,
    page_size: parsed.page_size,
    facets,
  };
}

export function gameFacets(game: ViewQuery["game"]): readonly string[] {
  if (game === "ALL") return [];
  return catalogueFacets[game] as readonly string[];
}

// Count semantics (ui-r2 §count): a non-default game counts once, plus one per
// applied narrowing facet. Sort, search and page never count.
export function appliedFacetCount(query: ViewQuery): number {
  const supported = new Set<string>([...COMMON_FACETS, ...gameFacets(query.game)]);
  return (query.game !== "ALL" ? 1 : 0) + [...COMMON_FACETS, ...GAME_FACET_KEYS].filter(
    (key) => key in query.facets && supported.has(key),
  ).length;
}

export function hasNarrowingFilters(query: ViewQuery): boolean {
  return query.game !== "ALL" || Object.keys(query.facets).length > 0;
}
