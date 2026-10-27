import "server-only";
import { z } from "zod";
import { CatalogueRecordSchema, type CatalogueRecord } from "../../contracts/catalogue";
import { GameSchema, UtcInstantSchema } from "../../contracts/common";
export { retryDelay } from "../../worker/ingestion/worker.js";
export const FixtureRowSchema = z.strictObject({
  source_id: z.string().min(1).max(300), source_card_id: z.string().min(1).max(300), source_printing_id: z.string().min(1).max(300),
  name: z.string().min(1).max(300), set_code: z.string().min(1).max(100), collector_number: z.string().min(1).max(100),
  language: z.string().min(1).max(30), finish: z.string().min(1).max(80), is_promo: z.boolean(), release_date: z.iso.date().nullable(),
  attributes: CatalogueRecordSchema.shape.attributes, faces: CatalogueRecordSchema.shape.faces,
  rights: z.enum(["AUTHORED_FIXTURE", "UNKNOWN"]), image_url: z.string().max(2000).optional(),
  price_cents: z.string().regex(/^(0|[1-9][0-9]*)$/).refine(n => BigInt(n) <= 1000000000n).nullable(),
});
export const FixturePageSchema = z.strictObject({
  synthetic: z.literal(true), source: z.enum(["SYNTHETIC:v1", "SYNTHETIC:v2"]), game: GameSchema,
  cursor: z.string().min(1).max(80), previous_cursor: z.string().max(80).nullable(), observed_at: UtcInstantSchema,
  snapshot_version: z.string().min(1).max(100), mapping_version: z.literal("synthetic-v1"), code_version: z.literal("B7-v1"),
  rows: z.array(FixtureRowSchema).max(100),
  replay_ids: z.array(z.uuid()).min(1).max(100).optional(),
});
export type FixturePage = z.infer<typeof FixturePageSchema>;
export function prepareFixturePage(records: readonly CatalogueRecord[], cursor: string, previous_cursor: string | null): FixturePage {
  if (!records.length || new Set(records.map(r => r.game)).size !== 1 || records.some(r => r.source !== "SYNTHETIC:v1")) throw new Error("FIXTURE_ONLY");
  return FixturePageSchema.parse({ synthetic: true, source: "SYNTHETIC:v1", game: records[0]!.game, cursor, previous_cursor,
    observed_at: "2026-01-01T00:00:00Z", snapshot_version: "authored-corpus-v1", mapping_version: "synthetic-v1", code_version: "B7-v1",
    rows: records.map(row => ({ source_id: row.source_id, source_card_id: row.card_id, source_printing_id: `${row.printing_id}:${row.language}`,
      name: row.name, set_code: row.set_code, collector_number: row.collector_number, language: row.language, finish: row.finish,
      is_promo: row.is_promo, release_date: row.release_date, attributes: row.attributes, faces: row.faces, rights: "AUTHORED_FIXTURE", price_cents: "100" })),
  });
}
// P1 SOURCE_USE_LEDGER.json rP1-r1 is evidence, not a clearance. U-S1..S6
// unresolved; an environment variable or a constructor flag cannot enable use.
export function productionAdapter(source: string): never { void source; throw new Error("SOURCE_USE_NOT_CLEARED"); }
