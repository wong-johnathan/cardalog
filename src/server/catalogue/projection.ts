import "server-only";
import { catalogueFacets, normalizeCatalogueQuery, type CatalogueRecord } from "../../contracts/catalogue";
import { artworkConfig, artworkKey } from "../artwork/cache";
// Allowlist at the boundary, even if a DB/fixture object contains more fields.
export function publicCard(row: CatalogueRecord & Record<string, unknown>) {
  const allowed = ["rarity", "type", ...(row.source === "TCGCSV" ? ["set_name"] : []), ...catalogueFacets[row.game]];
  const config = artworkConfig(process.env);
  return {
    id: row.id, card_id: row.card_id, printing_id: row.printing_id, game: row.game, name: row.name,
    set_code: row.set_code, collector_number: row.collector_number, language: row.language, finish: row.finish,
    is_promo: row.is_promo, release_date: row.release_date,
    attributes: Object.fromEntries(allowed.filter(k => Object.hasOwn(row.attributes, k)).map(k => [k, row.attributes[k]])),
    faces: row.source === "TCGCSV" ? [] : row.faces.map(face => ({ name: face.name, text: face.text })),
    art: config && artworkKey(row, config.productIds) ? { url: `/api/catalogue/cards/${encodeURIComponent(row.id)}/art`, reason: null } : { url: null, reason: "ART_UNAVAILABLE" as const },
  };
}
const cmp = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
export function browseCatalogue(rows: readonly CatalogueRecord[], input: unknown) {
  const { query, cleared_facets } = normalizeCatalogueQuery(input);
  const needle = query.q.toLowerCase();
  const supported = query.game === "ALL" ? [] : catalogueFacets[query.game];
  const result = rows.filter(row => {
    if (query.game !== "ALL" && row.game !== query.game) return false;
    if (needle && !`${row.name} ${row.faces.map(f => f.name).join(" ")}`.toLowerCase().includes(needle)) return false;
    if (query.set !== undefined && row.set_code !== query.set) return false;
    if (query.finish !== undefined && row.finish !== query.finish) return false;
    if (query.language !== undefined && row.language !== query.language) return false;
    return ["rarity", "type", ...supported].every(key => {
      const value = query[key as keyof typeof query];
      if (value === undefined) return true;
      const field = row.attributes[key];
      return Array.isArray(field) ? field.includes(String(value)) : String(field) === String(value);
    });
  });
  result.sort((a, b) => {
    let order = 0;
    if (query.sort === "release_desc") order = cmp(b.release_date ?? "", a.release_date ?? "");
    else if (query.sort === "collector_number") order = cmp(a.collector_number, b.collector_number);
    else if (query.sort === "relevance") order = Number(!a.name.toLowerCase().startsWith(needle)) - Number(!b.name.toLowerCase().startsWith(needle));
    if (!order) order = cmp(a.name, b.name) * (query.sort === "name_desc" ? -1 : 1);
    return order || cmp(a.id, b.id);
  });
  const start = (query.page - 1) * query.page_size;
  return { query, cleared_facets, total: result.length, rows: result.slice(start, start + query.page_size).map(publicCard) };
}
