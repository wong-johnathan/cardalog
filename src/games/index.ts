import { riftbound } from "./riftbound";
import { pokemon } from "./pokemon";
import { lorcana } from "./lorcana";
import { mtg } from "./mtg";
import { legacyGa } from "./legacy-ga";
import type { GameCode, GameDefinition, GameFacetKey } from "./types";

export type { GameCode, GameDefinition, GameFacetKey, ProviderCandidate } from "./types";

/** Workspace selector order; GA is retained as a legacy data identity. */
export const ACTIVE_GAME_CODES = ["RIFTBOUND", "POKEMON", "LORCANA", "MTG"] as const satisfies readonly GameCode[];
/** Persisted codes, preserving the existing common contract's ordering. */
export const GAME_CODES = ["MTG", "POKEMON", "GA", "RIFTBOUND", "LORCANA"] as const satisfies readonly GameCode[];
export type ActiveGameCode = typeof ACTIVE_GAME_CODES[number];

export const GAME_REGISTRY = Object.freeze({
  MTG: mtg,
  POKEMON: pokemon,
  GA: legacyGa,
  RIFTBOUND: riftbound,
  LORCANA: lorcana,
} satisfies Record<GameCode, GameDefinition>);

export type GameSlug = typeof GAME_REGISTRY[GameCode]["slug"];
export type ActiveGameSlug = typeof GAME_REGISTRY[ActiveGameCode]["slug"];

export const GAME_LABELS: Readonly<Record<string, string>> = Object.freeze({
  ALL: "All games",
  ...Object.fromEntries(GAME_CODES.map(code => [code, GAME_REGISTRY[code].label])),
});

export const GAME_FACETS = Object.freeze({
  MTG: mtg.facets,
  POKEMON: pokemon.facets,
  GA: legacyGa.facets,
  RIFTBOUND: riftbound.facets,
  LORCANA: lorcana.facets,
});
export const GAME_FACET_KEYS: readonly GameFacetKey[] = Object.freeze(
  [...new Set(GAME_CODES.flatMap(code => [...GAME_FACETS[code]]))],
);
export const FACET_LABELS: Readonly<Record<string, string>> = Object.freeze({
  set: "Set", rarity: "Rarity", type: "Type", finish: "Finish", language: "Language",
  color: "Color", mana_value: "Mana value", element: "Element", stage: "Stage",
  level: "Level", domain: "Domain", energy: "Energy", ink: "Ink", inkable: "Inkable",
});

export function isGameCode(value: unknown): value is GameCode {
  return typeof value === "string" && GAME_CODES.some(code => code === value);
}

export function isActiveGameCode(value: unknown): value is ActiveGameCode {
  return typeof value === "string" && ACTIVE_GAME_CODES.some(code => code === value);
}

/** Exact lowercase slug matching; never interpret an invalid slug as ALL. */
export function gameCodeFromSlug(slug: string): GameCode | undefined {
  return GAME_CODES.find(code => GAME_REGISTRY[code].slug === slug);
}

export function activeGameFromSlug(slug: string): ActiveGameCode | undefined {
  return ACTIVE_GAME_CODES.find(code => GAME_REGISTRY[code].slug === slug);
}

export function gameSlugFromCode<T extends GameCode>(code: T): typeof GAME_REGISTRY[T]["slug"] {
  return GAME_REGISTRY[code].slug;
}
