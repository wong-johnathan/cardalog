import "server-only";
import type { PrismaClient } from "../generated/prisma/client";
import { CatalogueRecordSchema, type CatalogueRecord } from "../../contracts/catalogue";
import { GameSchema, IdSchema, type Game } from "../../contracts/common";
import { browseCatalogue, publicCard } from "./projection";
import { priceHistory, rankMovers, setCompletion, type InsightPoint } from "../insights/models";
import { catalogueColumns, catalogueFrom, cataloguePageSql, catalogueScopeSql, type CatalogueGameScope } from "./query";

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
  private async records(game: CatalogueGameScope = "ALL", setCode?: string): Promise<CatalogueRecord[]> {
    // P1 has no production source-use clearance. No environment source flags
    // override it. Demo mode reads only explicitly authored namespaces.
    const scope = catalogueScopeSql(game, setCode);
    if (!this.fixtureMode) return [];
    const rows = await this.db.$queryRawUnsafe<unknown[]>(`SELECT ${catalogueColumns} ${catalogueFrom} WHERE ${scope.where} ORDER BY v.id`, ...scope.values);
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
    if (count[0]!.unicode_fallback) return { ...browseCatalogue(await this.records(sql.query.game), input), ...this.status() };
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
  async movers(from: string, to: string, rawGame: CatalogueGameScope = "ALL") {
    const scope = catalogueScopeSql(rawGame);
    // Validate the time window using the established ranking contract even
    // when fixture mode is disabled (or when there are no variants).
    const empty = rankMovers([], from, to);
    type MoverCard = { name: string; game: Game };
    const byId: Record<string, MoverCard> = {};
    if (!this.fixtureMode) return { ...empty, game: scope.game, byId, ...this.status() };
    const moverCardSchema = CatalogueRecordSchema.pick({ id: true, name: true, game: true });
    const rawRows = await this.db.$queryRawUnsafe<unknown[]>(`SELECT v.id,c.name,c.game_code game ${catalogueFrom} WHERE ${scope.where} ORDER BY v.id`, ...scope.values);
    const rows = rawRows.map(row => moverCardSchema.parse(row));
    if (rows.length === 0) return { ...empty, game: scope.game, byId, ...this.status() };
    const values = [...scope.values];
    const bind = (value: string) => { values.push(value); return `$${values.length}::timestamptz`; };
    const start = bind(new Date(from).toISOString());
    const end = bind(new Date(to).toISOString());
    // Compare millisecond windows rather than timestamp equality. The
    // established rankMovers model compares Date.parse (millisecond precision)
    // to the requested instant, including sub-millisecond stored timestamps.
    const points = await this.db.$queryRawUnsafe<(InsightPoint & { variant_id: string })[]>(`SELECT pp.variant_id,pp.source,pp.currency,pp.quote_type,pp.source_scope,pp.value_cents::text,to_char(pp.as_of AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as_of ${catalogueFrom} JOIN "PricePoint" pp ON pp.variant_id=v.id WHERE ${scope.where} AND pp.source='SYNTHETIC:v1' AND ((pp.as_of>=${start} AND pp.as_of<${start}+interval '1 millisecond') OR (pp.as_of>=${end} AND pp.as_of<${end}+interval '1 millisecond')) ORDER BY pp.variant_id,pp.as_of`, ...values);
    const pointsById = new Map<string, InsightPoint[]>();
    for (const point of points) {
      const group = pointsById.get(point.variant_id);
      if (group) group.push(point);
      else pointsById.set(point.variant_id, [point]);
    }
    const rankingInput = rows.map(row => {
      byId[row.id] = { name: row.name, game: row.game };
      const variantPoints = pointsById.get(row.id) ?? [];
      return { id: row.id, baseline: variantPoints.find(p => Date.parse(p.as_of) === Date.parse(from)) ?? null, current: variantPoints.find(p => Date.parse(p.as_of) === Date.parse(to)) ?? null };
    });
    return { ...rankMovers(rankingInput, from, to), game: scope.game, byId, ...this.status() };
  }
  async sets(rawGame: CatalogueGameScope = "ALL") {
    const scope = catalogueScopeSql(rawGame);
    const rows = this.fixtureMode ? await this.db.$queryRawUnsafe<{ game: Game; set_code: string; count: number }[]>(`SELECT c.game_code game,p.set_code,count(*)::int count ${catalogueFrom} WHERE ${scope.where} GROUP BY c.game_code,p.set_code ORDER BY c.game_code,p.set_code`, ...scope.values) : [];
    return { game: scope.game, rows, ...this.status() };
  }
  private async setTargets(identity: string) {
    const separator = identity.indexOf(":");
    const game = GameSchema.safeParse(identity.slice(0, separator));
    const setCode = identity.slice(separator + 1);
    if (separator < 1 || !game.success || !setCode || setCode.length > 100) throw new Error("NOT_FOUND");
    const rows = await this.records(game.data, setCode);
    if (!rows.length) throw new Error("NOT_FOUND");
    // Set estimates need only the latest comparable USD snapshot. Batch the
    // query in the selected game/set rather than issuing one history request
    // per printing/finish. Keep null quotes: a missing latest value cannot be
    // replaced with an older value merely because it is populated.
    const scope = catalogueScopeSql(game.data, setCode);
    const now = Date.now();
    const latest = await this.db.$queryRawUnsafe<(InsightPoint & { variant_id: string })[]>(`SELECT DISTINCT ON (pp.variant_id) pp.variant_id,pp.source,pp.currency,pp.quote_type,pp.source_scope,pp.value_cents::text,to_char(pp.as_of AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as_of ${catalogueFrom} JOIN "PricePoint" pp ON pp.variant_id=v.id WHERE ${scope.where} AND pp.source='SYNTHETIC:v1' AND pp.currency='USD' AND pp.source_scope='FINISH' AND pp.quote_type='SNAPSHOT' AND pp.as_of<$${scope.values.length + 1}::timestamptz ORDER BY pp.variant_id,pp.as_of DESC`, ...scope.values, new Date(now + 1).toISOString());
    const byId = new Map(latest.map(point => [point.variant_id, point]));
    const targets = rows.map(row => {
      const point = byId.get(row.id);
      const ref = this.current(point ? [point] : [], now);
      return { id: row.id, printing_id: row.printing_id, language: row.language, finish: row.finish, is_promo: row.is_promo, reference_cents: ref?.freshness === "CURRENT" ? ref.value.amount_cents : null };
    });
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
