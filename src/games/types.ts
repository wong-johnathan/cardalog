import type { Game } from "../contracts/common";

export type GameCode = Game;
export type GameFacetKey =
  | "color" | "mana_value"
  | "element" | "stage" | "level"
  | "domain" | "energy"
  | "ink" | "inkable";

/**
 * Discovery metadata only. A candidate is not a configured or approved data
 * source, and this browser-safe descriptor grants no permission to ingest it.
 */
export type ProviderCandidate = Readonly<{
  id: string;
  label: string;
  documentation: string;
  data: readonly ("catalogue" | "images" | "prices")[];
  clearance: "UNVERIFIED";
}>;

export type GameDefinition = Readonly<{
  code: GameCode;
  slug: string;
  label: string;
  status: "active" | "legacy";
  facets: readonly GameFacetKey[];
  providers: readonly ProviderCandidate[];
}>;
