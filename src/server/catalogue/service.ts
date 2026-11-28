import "server-only";
import type { PrismaClient } from "../generated/prisma/client";
import { CatalogueRecordSchema, type CatalogueRecord } from "../../contracts/catalogue";
import { IdSchema } from "../../contracts/common";
import { browseCatalogue, publicCard } from "./projection";
import { priceHistory, rankMovers, setCompletion, type InsightPoint } from "../insights/models";
import { catalogueColumns, catalogueFrom, cataloguePageSql } from "./query";

export const catalogueNotice = "Authored synthetic fixtures only — not live provider data or complete five-game coverage.";
type PublicCount = { total: number; unicode_fallback: boolean }[];
// Public count queries dominated the retained plans of the failed 20-user load.
// Share only identical queries already in flight, scoped to the actual client.
// No result survives settlement; page rows, private data and failures are never
// cached or retried. Bound retained keys even with many distinct search inputs.
const pendingCounts = new WeakMap<object, Map<string, Promise<PublicCount>>>();
function publicCount(db: Pick<PrismaClient, "$queryRawUnsafe">, sql: string, values: unknown[]) {
  let pending = pendingCounts.get(db);
  if (!pending) { pending = new Map(); pendingCounts.set(db, pending); }
  const key = JSON.stringify([sql, values]);
  const existing = pending.get(key);
  if (existing) return existing;
  const query = db.$queryRawUnsafe<PublicCount>(sql, ...values);
  if (pending.size >= 32) return query;
  const shared = Promise.resolve(query).then(
    result => { pending.delete(key); return result; },
    error => { pending.delete(key); throw error; },
  );
  pending.set(key, shared);
  return shared;
}
export class CatalogueReader {
  constructor(private readonly db: Pick<PrismaClient, "$queryRawUnsafe">, private readonly fixtureMode = false) {}
  private async records(): Promise<CatalogueRecord[]> {
    // P1 has no production source-use clearance. No environment source flags
    // override it. Demo mode reads only explicitly authored namespaces.
    if (!this.fixtureMode) return [];
    const rows = await this.db.$queryRawUnsafe<unknown[]>(`SELECT v.id,p.card_id,p.id printing_id,c.game_code game,c.name,p.set_code,p.collector_number,v.language,v.finish,p.is_promo,to_char(p.release_date,'YYYY-MM-DD') release_date,s.source,s.source_id,c.gameplay_fields attributes,p.faces FROM "Variant" v JOIN "Printing" p ON p.id=v.printing_id JOIN "Card" c ON c.id=p.card_id JOIN "SourceIdentity" s ON s.target_kind='VARIANT' AND s.target_id=v.id AND s.game_code=c.game_code WHERE s.source='SYNTHETIC:v1' ORDER BY v.id`);
    return rows.map(row => CatalogueRecordSchema.parse(row));
  }
  private async points(id: string): Promise<InsightPoint[]> {
    if (!this.fixtureMode) return [];
    return this.db.$queryRawUnsafe<InsightPoint[]>(`SELECT source,currency,quote_type,source_scope,value_cents::text,to_char(as_of AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as_of FROM "PricePoint" WHERE variant_id=$1::uuid AND source='SYNTHETIC:v1' ORDER BY as_of`, id);
  }
  private current(points: readonly InsightPoint[], now: number) {
    const eligible = points.filter(p => p.currency === "USD" && p.source_scope === "FINISH" && p.quote_type === "SNAPSHOT" && Date.parse(p.as_of) <= now);
    const latest = eligible.at(-1);
    if (!latest || latest.value_cents === null) return null;
    return { source: latest.source, currency: "USD" as const, quote_type: latest.quote_type, source_scope: latest.source_scope, as_of: latest.as_of,
      value: { amount_cents: latest.value_cents, currency: "USD" as const }, freshness: now - Date.parse(latest.as_of) > 86400000 ? "STALE" as const : "CURRENT" as const,
      condition_specific: false, realizable_sale_value: false };
  }
  private status() { return this.fixtureMode ? { mode: "fixture", notice: catalogueNotice, production_coverage: "UNMEASURED" } : { mode: "unavailable", notice: "Production source use and mapping not cleared.", production_coverage: "UNMEASURED" }; }
  async browse(input: unknown = {}) {
    if (!this.fixtureMode) return { ...browseCatalogue([], input), ...this.status() };
    const sql = cataloguePageSql(input);
    const [count, rows] = await Promise.all([
      publicCount(this.db, sql.count, sql.countValues),
      this.db.$queryRawUnsafe<unknown[]>(sql.page, ...sql.values),
    ]);
    if (count[0]!.unicode_fallback) return { ...browseCatalogue(await this.records(), input), ...this.status() };
    return { query: sql.query, cleared_facets: sql.cleared_facets, total: count[0]!.total,
      rows: rows.map(row => publicCard(CatalogueRecordSchema.parse(row))), ...this.status() };
  }
  async detail(id: string, now = Date.now()) {
    IdSchema.parse(id);
    const row = this.fixtureMode ? (await this.db.$queryRawUnsafe<unknown[]>(`SELECT ${catalogueColumns} ${catalogueFrom} WHERE s.source='SYNTHETIC:v1' AND v.id=$1::uuid LIMIT 1`, id))[0] : undefined;
    if (!row) throw new Error("NOT_FOUND");
    const record = CatalogueRecordSchema.parse(row);
    return { ...publicCard(record), reference: this.current(await this.points(record.id), now), ...this.status() };
  }
  async history(id: string, from: string, to: string) {
    await this.detail(id);
    return { variant_id: id, days: priceHistory(await this.points(id), from, to), ...this.status() };
  }
  async movers(from: string, to: string) {
    const records = await this.records();
    const values = await Promise.all(records.map(async r => {
      const points = await this.points(r.id);
      return { id: r.id, baseline: points.find(p => Date.parse(p.as_of) === Date.parse(from)) ?? null, current: points.find(p => Date.parse(p.as_of) === Date.parse(to)) ?? null };
    }));
    return { ...rankMovers(values, from, to), ...this.status() };
  }
  private async setTargets(identity: string) {
    const rows = (await this.records()).filter(r => `${r.game}:${r.set_code}` === identity);
    if (!rows.length) throw new Error("NOT_FOUND");
    const targets = await Promise.all(rows.map(async row => {
      const ref = this.current(await this.points(row.id), Date.now());
      return { id: row.id, printing_id: row.printing_id, language: row.language, finish: row.finish, is_promo: row.is_promo, reference_cents: ref?.freshness === "CURRENT" ? ref.value.amount_cents : null };
    }));
    return { rows, targets };
  }
  async completion(identity: string, options: { mode: "PRINTINGS" | "ALL_FINISHES"; include_promos: boolean }, owned: Readonly<Record<string, number>>) {
    const { targets } = await this.setTargets(identity);
    return { model: setCompletion(targets, owned, options),
      owned_eligible_variants: setCompletion(targets, owned, { ...options, mode: "ALL_FINISHES" }).owned_targets,
      ...this.status() };
  }
  async set(identity: string, options = { mode: "PRINTINGS" as "PRINTINGS" | "ALL_FINISHES", include_promos: false }) {
    const { rows, targets } = await this.setTargets(identity);
    // Public denominator only. Never query holdings here.
    return { identity, targets: rows.map(publicCard), completion: setCompletion(targets, {}, options), owned_scope: "NOT_REQUESTED", ...this.status() };
  }
}
