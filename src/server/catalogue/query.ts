import "server-only";
import { catalogueFacets, normalizeCatalogueQuery } from "../../contracts/catalogue";
import { GameSchema, type Game } from "../../contracts/common";
import { z } from "zod";

// Only values are parameterized. Identifiers and sort fragments are selected
// from server-owned allowlists; public queries never join private stock/finance.
export const catalogueColumns = `v.id,p.card_id,p.id printing_id,c.game_code game,c.name,p.set_code,p.collector_number,v.language,v.finish,p.is_promo,to_char(p.release_date,'YYYY-MM-DD') release_date,s.source,s.source_id,c.gameplay_fields attributes,p.faces`;
export const catalogueFrom = `FROM "Variant" v JOIN "Printing" p ON p.id=v.printing_id JOIN "Card" c ON c.id=p.card_id JOIN "SourceIdentity" s ON s.target_kind='VARIANT' AND s.target_id=v.id AND s.game_code=c.game_code`;

export const CatalogueGameScopeSchema = z.enum(["ALL", ...GameSchema.options]);
export type CatalogueGameScope = "ALL" | Game;
export type CatalogueSourceMode = "fixture" | "live";

// Every public aggregate honours the same explicitly approved namespace as
// the catalogue. Scope before reading prices/variants, not after ranking or
// grouping them. All game/set values remain bound SQL parameters.
export function catalogueScopeSql(rawGame: CatalogueGameScope = "ALL", setCode?: string, sourceMode: CatalogueSourceMode = "fixture") {
  const game = CatalogueGameScopeSchema.parse(rawGame);
  const values: string[] = [];
  const conditions = sourceMode === "fixture" ? ["s.source='SYNTHETIC:v1'"] : [
    "s.source='TCGCSV'",
    `EXISTS(SELECT 1 FROM "ProviderApproval" pa WHERE pa.game_code=c.game_code AND pa.source='TCGCSV' AND pa.enabled IS TRUE AND pa.approved_at<=transaction_timestamp())`,
  ];
  if (game !== "ALL") {
    values.push(game);
    conditions.push(`c.game_code=$${values.length}::"GameCode"`);
  }
  if (setCode !== undefined) {
    values.push(z.string().min(1).max(100).parse(setCode));
    conditions.push(`p.set_code=$${values.length}::text`);
  }
  return { game, where: conditions.join(" AND "), values };
}
export function cataloguePageSql(input: unknown, sourceMode: CatalogueSourceMode = "fixture") {
  const normalized = normalizeCatalogueQuery(input);
  const { query } = normalized;
  const scope = catalogueScopeSql(query.game, undefined, sourceMode);
  const values: unknown[] = [...scope.values];
  const bind = (value: unknown) => { values.push(value); return `$${values.length}`; };
  const conditions = [scope.where];
  if (query.q) conditions.push(`strpos(lower(c.name||' '||coalesce((SELECT string_agg(face->>'name',' ' ORDER BY ordinal) FROM jsonb_array_elements(p.faces) WITH ORDINALITY AS f(face,ordinal)),'')),${bind(query.q.toLowerCase())}::text)>0`);
  for (const [key, column] of [["set", "p.set_code"], ["finish", "v.finish"], ["language", "v.language"]] as const) {
    if (query[key] !== undefined) {
      const value = bind(query[key]);
      conditions.push(key === "set" && sourceMode === "live" ? `(p.set_code=${value}::text OR c.gameplay_fields->>'set_name'=${value}::text)` : `${column}=${value}::text`);
    }
  }
  for (const key of ["rarity", "type", ...(query.game === "ALL" ? [] : catalogueFacets[query.game])]) {
    const value = query[key as keyof typeof query];
    if (value === undefined) continue;
    const field = `c.gameplay_fields->${bind(key)}::text`, expected = bind(String(value));
    conditions.push(`(CASE WHEN jsonb_typeof(${field})='array' THEN ${field} @> jsonb_build_array(${expected}::text) ELSE coalesce(c.gameplay_fields->>${`$${values.length - 1}`}::text,'undefined')=${expected}::text END)`);
  }
  const countValues = [...values];
  const order: string[] = [];
  if (query.sort === "release_desc") order.push("coalesce(to_char(p.release_date,'YYYY-MM-DD'),'') COLLATE \"C\" DESC");
  if (query.sort === "collector_number") order.push('p.collector_number COLLATE "C"');
  if (query.sort === "relevance") order.push(`(NOT starts_with(lower(c.name),${bind(query.q.toLowerCase())}::text))`);
  order.push(`c.name COLLATE "C" ${query.sort === "name_desc" ? "DESC" : "ASC"}`, "v.id");
  const where = `${catalogueFrom} WHERE ${conditions.join(" AND ")}`;
  // JS uses Unicode full case conversion and UTF-16 lexical order. PostgreSQL
  // C ordering/lowercase is equivalent only for ASCII. Never silently change
  // authored Unicode semantics: flag that corpus for the exact legacy oracle.
  const unicode = sourceMode === "live" ? "false" : `EXISTS(SELECT 1 FROM "Card" c WHERE octet_length(c.name)<>char_length(c.name) AND EXISTS(SELECT 1 FROM "Printing" p JOIN "Variant" v ON v.printing_id=p.id JOIN "SourceIdentity" s ON s.target_id=v.id AND s.game_code=c.game_code WHERE p.card_id=c.id AND s.source='SYNTHETIC:v1' AND s.target_kind='VARIANT')) OR EXISTS(SELECT 1 FROM "Printing" p WHERE (octet_length(p.collector_number)<>char_length(p.collector_number) OR octet_length(p.faces::text)<>char_length(p.faces::text)) AND EXISTS(SELECT 1 FROM "Variant" v JOIN "Card" c ON c.id=p.card_id JOIN "SourceIdentity" s ON s.target_id=v.id AND s.game_code=c.game_code WHERE v.printing_id=p.id AND s.source='SYNTHETIC:v1' AND s.target_kind='VARIANT'))`;
  return { ...normalized, values, countValues, count: `SELECT count(*)::int total,${unicode} unicode_fallback ${where}`, page: `SELECT ${catalogueColumns} ${where} ORDER BY ${order.join(",")} LIMIT ${query.page_size} OFFSET ${(query.page - 1) * query.page_size}` };
}
