// Browser-test data fixtures. These are test doubles that shape the published
// public projections for the component harness; they never constitute a
// production read model and are kept independent of server-only code so they
// bundle into the isolated harness. Grounded in the authored synthetic corpus.

import { catalogueFixtures } from "../../../fixtures/catalogue/corpus";
import type { CatalogueRecord } from "../../../src/contracts/catalogue";
import type {
  BrowseResponse, Completion, DetailResponse, HistoryResponse, MoversResponse, PublicCard, SetResponse,
} from "../../../src/components/catalogue/types";

const ATTRIBUTE_KEYS = ["rarity", "type", "color", "mana_value", "element", "stage", "level", "domain", "energy", "ink", "inkable"];
const FACET_KEYS = ["set", "rarity", "type", "finish", "language", "color", "mana_value", "element", "stage", "level", "domain", "energy", "ink", "inkable"];

export function publicCard(record: CatalogueRecord): PublicCard {
  const attributes: Record<string, string | number | boolean | string[]> = {};
  for (const key of ATTRIBUTE_KEYS) {
    if (record.attributes[key] !== undefined) attributes[key] = record.attributes[key];
  }
  return {
    id: record.id,
    card_id: record.card_id,
    printing_id: record.printing_id,
    game: record.game,
    name: record.name,
    set_code: record.set_code,
    collector_number: record.collector_number,
    language: record.language,
    finish: record.finish,
    is_promo: record.is_promo,
    release_date: record.release_date,
    attributes,
    faces: record.faces,
    art: { url: null, reason: "ART_UNAVAILABLE" },
  };
}

// B7's admitted public fixture corpus is English-only. Alternate-language rows
// remain authored ingestion inputs but are quarantined by the closed schema and
// must not appear in a browser double as if they were public catalogue output.
export const allPublicCards: PublicCard[] = catalogueFixtures.filter((record) => record.language === "en").map(publicCard);

export const FIXTURE_NOTICE = "Authored synthetic fixtures only — not live provider data or complete five-game coverage.";

export function browseResponse(input: Record<string, string | number | undefined> = {}): BrowseResponse {
  const game: BrowseResponse["query"]["game"] = typeof input.game === "string" && ["ALL", "MTG", "POKEMON", "GA", "RIFTBOUND", "LORCANA"].includes(input.game)
    ? (input.game as BrowseResponse["query"]["game"])
    : "ALL";
  const q = typeof input.q === "string" ? input.q : "";
  let rows = allPublicCards.slice();
  if (game !== "ALL") rows = rows.filter((row) => row.game === game);
  if (q) {
    const needle = q.toLowerCase();
    rows = rows.filter((row) => row.name.toLowerCase().includes(needle));
  }
  for (const key of FACET_KEYS) {
    const value = input[key];
    if (typeof value !== "string" || value === "") continue;
    rows = rows.filter((row) => {
      if (key === "set") return row.set_code === value;
      if (key === "finish") return row.finish === value;
      if (key === "language") return row.language === value;
      const attribute = row.attributes[key];
      return attribute !== undefined && String(attribute) === value;
    });
  }
  const sort: NonNullable<BrowseResponse["query"]["sort"]> = typeof input.sort === "string" && ["name", "name_desc", "relevance", "release_desc", "collector_number"].includes(input.sort)
    ? (input.sort as NonNullable<BrowseResponse["query"]["sort"]>)
    : q ? "relevance" : "name";
  const sorted = rows.slice();
  if (sort === "name") sorted.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  else if (sort === "name_desc") sorted.sort((a, b) => b.name.localeCompare(a.name) || b.id.localeCompare(a.id));
  else if (sort === "collector_number") sorted.sort((a, b) => a.collector_number.localeCompare(b.collector_number) || a.id.localeCompare(b.id));
  const page = typeof input.page === "number" && input.page > 0 ? input.page : 1;
  const pageSize = typeof input.page_size === "number" ? input.page_size : 24;
  const start = (page - 1) * pageSize;
  return {
    query: { game, q, sort, page, page_size: pageSize },
    cleared_facets: [],
    total: sorted.length,
    rows: sorted.slice(start, start + pageSize),
    mode: "fixture",
    notice: FIXTURE_NOTICE,
    production_coverage: "UNMEASURED",
  };
}

export function detailResponse(id: string): DetailResponse {
  const card = allPublicCards.find((row) => row.id === id) ?? allPublicCards[0]!;
  return {
    ...card,
    reference: {
      source: "SYNTHETIC:v1",
      currency: "USD",
      quote_type: "SNAPSHOT",
      source_scope: "FINISH",
      as_of: "2026-01-01T00:00:00Z",
      value: { amount_cents: "100", currency: "USD" },
      freshness: "CURRENT",
      condition_specific: false,
      realizable_sale_value: false,
    },
    mode: "fixture",
    notice: FIXTURE_NOTICE,
    production_coverage: "UNMEASURED",
  };
}

export function historyResponse(): HistoryResponse {
  const point = (as_of: string, amount: string) => ({ source: "SYNTHETIC:v1", currency: "USD" as const, quote_type: "SNAPSHOT", source_scope: "FINISH", as_of, value: { amount_cents: amount, currency: "USD" as const } });
  return {
    variant_id: allPublicCards[0]!.id,
    days: [
      { day: "2026-01-01", timezone: "UTC", break_before: false, reason: null, points: [point("2026-01-01T00:00:00Z", "100")] },
      { day: "2026-01-02", timezone: "UTC", break_before: false, reason: "MISSING_DAY", points: [] },
      { day: "2026-01-03", timezone: "UTC", break_before: false, reason: null, points: [point("2026-01-03T00:00:00Z", "150")] },
      { day: "2026-01-04", timezone: "UTC", break_before: false, reason: "NON_USD", points: [] },
    ],
    mode: "fixture",
    notice: FIXTURE_NOTICE,
    production_coverage: "UNMEASURED",
  };
}

export function moversResponse(): MoversResponse {
  return {
    game: "ALL",
    from: "2026-01-01T00:00:00Z",
    to: "2026-01-03T00:00:00Z",
    timezone: "UTC",
    rounding: "basis-point floor",
    rows: [
      { id: allPublicCards[0]!.id, delta_cents: "50", percent_basis_points: "5000" },
      { id: allPublicCards[1]!.id, delta_cents: "-10", percent_basis_points: "-1000" },
    ],
    excluded: [{ id: allPublicCards[2]!.id, reason: "ZERO_BASELINE" }],
    byId: Object.fromEntries(allPublicCards.slice(0, 3).map(row => [row.id, { name: row.name, game: row.game }])),
    mode: "fixture",
    notice: FIXTURE_NOTICE,
    production_coverage: "UNMEASURED",
  };
}

export function setResponse(): SetResponse {
  const targets = allPublicCards.filter((row) => row.set_code === "DEMO-MTG" && row.language === "en" && !row.is_promo);
  const printing = targets[0]!;
  const completion: Completion = {
    mode: "PRINTINGS",
    include_promos: false,
    language: "en",
    estimate_policy: "missing-priced at lowest comparable reference",
    denominator: 1,
    owned_targets: 0,
    percent_basis_points: "0",
    missing: [{ id: printing.printing_id, eligible_variants: targets.map((target) => target.id), estimate: { amount_cents: "100", currency: "USD" } }],
    known_missing_subtotal: { amount_cents: "100", currency: "USD" },
    missing_price_targets: 0,
  };
  return {
    identity: "MTG:DEMO-MTG",
    targets,
    completion,
    owned_scope: "NOT_REQUESTED",
    mode: "fixture",
    notice: FIXTURE_NOTICE,
    production_coverage: "UNMEASURED",
  };
}
