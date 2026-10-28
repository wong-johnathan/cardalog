import { z } from "zod";
import { GameSchema, IdSchema, UtcInstantSchema, UnitMoneySchema } from "./common";

export const catalogueFacets = {
  MTG: ["color", "mana_value"], POKEMON: ["element", "stage"], GA: ["element", "level"],
  RIFTBOUND: ["domain", "energy"], LORCANA: ["ink", "inkable"],
} as const;
export const CatalogueQuerySchema = z.strictObject({
  game: z.enum(["ALL", ...GameSchema.options]).default("ALL"), q: z.string().trim().max(500).default(""),
  sort: z.enum(["name", "name_desc", "relevance", "release_desc", "collector_number"]).optional(),
  page: z.coerce.number().int().min(1).max(100000).default(1), page_size: z.coerce.number().int().min(1).max(100).default(24),
  set: z.string().max(100).optional(), rarity: z.string().max(100).optional(), type: z.string().max(100).optional(),
  finish: z.string().max(80).optional(), language: z.string().max(30).optional(),
  color: z.string().max(80).optional(), mana_value: z.string().max(80).optional(), element: z.string().max(80).optional(),
  stage: z.string().max(80).optional(), level: z.string().max(80).optional(), domain: z.string().max(80).optional(),
  energy: z.string().max(80).optional(), ink: z.string().max(80).optional(), inkable: z.enum(["true", "false"]).optional(),
});
export type CatalogueQuery = z.infer<typeof CatalogueQuerySchema>;
const gameKeys = [...new Set(Object.values(catalogueFacets).flat())];
export function normalizeCatalogueQuery(input: unknown) {
  const parsed = CatalogueQuerySchema.parse(input);
  const supported: readonly string[] = parsed.game === "ALL" ? [] : catalogueFacets[parsed.game];
  const cleared_facets: string[] = [];
  for (const key of gameKeys) if (parsed[key] !== undefined && !supported.includes(key)) { delete parsed[key]; cleared_facets.push(key); }
  return { query: { ...parsed, sort: parsed.sort ?? (parsed.q ? "relevance" as const : "name" as const) }, cleared_facets };
}
export const PublicAttributesSchema = z.record(z.string(), z.union([z.string(), z.number().int(), z.boolean(), z.array(z.string())]));
export const CatalogueRecordSchema = z.strictObject({
  id: IdSchema, card_id: IdSchema, printing_id: IdSchema, game: GameSchema, name: z.string().min(1).max(300),
  set_code: z.string().min(1).max(100), collector_number: z.string().min(1).max(100),
  language: z.string().min(1).max(30), finish: z.string().min(1).max(80), is_promo: z.boolean(),
  release_date: z.iso.date().nullable(), source: z.string().min(1).max(100), source_id: z.string().min(1).max(300),
  attributes: PublicAttributesSchema, faces: z.array(z.strictObject({ name: z.string().max(300), text: z.string().max(10000) })).max(10),
});
export type CatalogueRecord = z.infer<typeof CatalogueRecordSchema>;
export const QuoteSchema = z.strictObject({
  source: z.string().min(1), currency: z.literal("USD"), quote_type: z.enum(["SNAPSHOT", "ARCHIVE", "PROVIDER_AGGREGATE"]),
  source_scope: z.literal("FINISH"), value: UnitMoneySchema.nullable(), as_of: UtcInstantSchema,
});
export const AnalysisRequestSchema = z.strictObject({ fixture_id: z.string().min(1).max(100), revision: z.string().max(30), game: GameSchema, name: z.string().min(1).max(300) });
export type AnalysisRequest = z.infer<typeof AnalysisRequestSchema>;
export type AnalysisResult = Readonly<{ fixture_id: string; revision: string; simulated_at: string; text: string }>;
export type AnalysisResponse = Readonly<{ mode: "simulated"; disclaimer: string; state: "success" | "cached" | "failure" | "unavailable" | "off"; label: string; result: AnalysisResult | null; previous_success: AnalysisResult | null; error: string | null }>;
