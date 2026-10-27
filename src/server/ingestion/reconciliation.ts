import "server-only";
import { GameSchema, type Game } from "../../contracts/common";
export type ExpectedCollectible = Readonly<{ game: Game; source: string; source_id: string; set_code: string; collector_number: string; language: string; finish: string; is_promo: boolean }>;
export type MappingKey = Readonly<{ game: Game; source: string; source_id: string }>;
const key = (row: MappingKey) => JSON.stringify([row.game, row.source, row.source_id]);
// Denominators must come from an independently audited expected-key manifest.
// A sample/provider response cannot establish the complete expected corpus.
export function reconcileCorpus(expected: readonly ExpectedCollectible[], verified: readonly MappingKey[], quarantined: readonly MappingKey[], evidence: { synthetic: boolean; revision: string }) {
  return GameSchema.options.map(game => {
    const rows = expected.filter(r => r.game === game);
    const unique = new Map(rows.map(r => [key(r), r]));
    const seen = new Set(verified.filter(r => r.game === game).map(key));
    const poison = new Set(quarantined.filter(r => r.game === game).map(key));
    const missing = [...unique].filter(([id]) => !seen.has(id) && !poison.has(id)).map(([, r]) => r);
    return { game, evidence, production_clearance: false, full_actual_corpus: { expected_count: null, verified_count: null, missing_count: null, quarantined_count: null, status: "UNMEASURED" },
      fixture_or_audited_manifest: { expected_count: unique.size, verified_count: [...unique.keys()].filter(id => seen.has(id)).length, quarantined_count: [...unique.keys()].filter(id => poison.has(id) && !seen.has(id)).length,
        duplicate_expected_keys: rows.length - unique.size, unexpected_verified_keys: [...seen].filter(id => !unique.has(id)), missing_keys: missing,
        dimensions: { sets: [...new Set(rows.map(r => r.set_code))].sort(), languages: [...new Set(rows.map(r => r.language))].sort(), finishes: [...new Set(rows.map(r => r.finish))].sort(), promos: rows.filter(r => r.is_promo).length } } };
  });
}
