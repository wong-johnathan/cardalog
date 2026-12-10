// Client-side shape descriptions for the delivered public read projections.
// These mirror the server allowlist exactly and never introduce fields the
// server does not emit. Browser-safe: no server-only imports.

import type { Money } from "../../contracts/common";
import type { CatalogueQuery } from "../../contracts/catalogue";

export type Game = "MTG" | "POKEMON" | "GA" | "RIFTBOUND" | "LORCANA";

export type PublicCard = {
  id: string;
  card_id: string;
  printing_id: string;
  game: Game;
  name: string;
  set_code: string;
  collector_number: string;
  language: string;
  finish: string;
  is_promo: boolean;
  release_date: string | null;
  attributes: Record<string, string | number | boolean | string[] | undefined>;
  faces: { name: string; text: string }[];
  art: { url: null; reason: "ART_UNAVAILABLE" } | { url: string; reason: null };
};

export type ReferenceQuote = Readonly<{
  source: string;
  currency: "USD";
  quote_type: string;
  source_scope: string;
  as_of: string;
  value: Money;
  freshness: "CURRENT" | "STALE";
  condition_specific: boolean;
  realizable_sale_value: boolean;
}>;

export type CatalogueStatus = Readonly<{
  mode: "fixture" | "unavailable" | string;
  notice: string;
  production_coverage: string;
}>;

export type BrowseResponse = CatalogueStatus & Readonly<{
  query: CatalogueQuery;
  cleared_facets: readonly string[];
  total: number;
  rows: readonly PublicCard[];
}>;

export type DetailResponse = PublicCard &
  CatalogueStatus &
  Readonly<{ reference: ReferenceQuote | null }>;

export type HistoryPoint = Readonly<{
  source: string;
  currency: string;
  quote_type: string;
  source_scope: string;
  as_of: string;
  value: Money;
}>;

export type HistoryDay = Readonly<{
  day: string;
  timezone: "UTC";
  break_before: boolean;
  reason: string | null;
  points: readonly HistoryPoint[];
}>;

export type HistoryResponse = CatalogueStatus &
  Readonly<{ variant_id: string; days: readonly HistoryDay[] }>;

export type MoverRow = Readonly<{ id: string; delta_cents: string; percent_basis_points: string; baseline_as_of?: string; current_as_of?: string }>;
export type MoverExcluded = Readonly<{ id: string; reason: string }>;

export type MoversResponse = CatalogueStatus &
  Readonly<{
    game: Game | "ALL";
    from: string;
    to: string;
    timezone: "UTC";
    rounding: string;
    rows: readonly MoverRow[];
    excluded: readonly MoverExcluded[];
    byId: Readonly<Record<string, { name: string; game: Game }>>;
    comparison?: string;
    total_ranked?: number;
    total_excluded?: number;
  }>;

export type SetSummaryResponse = CatalogueStatus &
  Readonly<{
    game: Game | "ALL";
    rows: readonly { game: Game; set_code: string; set_name?: string | null; count: number }[];
  }>;

export type Completion = {
  mode: "PRINTINGS" | "ALL_FINISHES";
  include_promos: boolean;
  language: string;
  estimate_policy: string;
  denominator: number;
  owned_targets: number;
  percent_basis_points: string | null;
  missing: { id: string; eligible_variants: string[]; estimate: Money | null }[];
  known_missing_subtotal: Money;
  missing_price_targets: number;
};

export type SetResponse = CatalogueStatus &
  Readonly<{
    identity: string;
    targets: readonly PublicCard[];
    completion: Completion;
    owned_scope: "NOT_REQUESTED";
  }>;
