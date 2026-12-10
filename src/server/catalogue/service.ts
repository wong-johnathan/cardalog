import "server-only";
import type { PrismaClient } from "../generated/prisma/client";
import { CatalogueRecordSchema, CatalogueQuerySchema, type CatalogueRecord } from "../../contracts/catalogue";
import { GameSchema, IdSchema, type Game } from "../../contracts/common";
import { browseCatalogue, publicCard } from "./projection";
import { priceHistory, rankMovers, setCompletion, type InsightPoint } from "../insights/models";
import { catalogueColumns, catalogueFrom, cataloguePageSql, catalogueScopeSql, CatalogueGameScopeSchema, type CatalogueSourceMode, type CatalogueGameScope } from "./query";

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
export const liveCatalogueNotice = "Operator-approved TCGCSV English market-listed singles and USD market references. Imported coverage can be incomplete; unavailable quotes stay unknown. TCGCSV artwork and rules text are not imported.";
export type CatalogueMode = CatalogueSourceMode | "unavailable";
export function catalogueStatus(mode: CatalogueMode) {
  // Do not claim publisher completeness merely because a source is approved.
  return { mode, notice: mode === "fixture" ? catalogueNotice : mode === "live" ? liveCatalogueNotice : "Production source use and mapping are not cleared.", production_coverage: "UNMEASURED" as const };
}
const sourceValue = (mode: CatalogueSourceMode) => mode === "fixture" ? "SYNTHETIC:v1" : "TCGCSV";
const quoteValue = (mode: CatalogueSourceMode) => mode === "fixture" ? "SNAPSHOT" : "MARKET";
const LIVE_MOVERS_LIMIT = 100;

export class CatalogueReader {
  constructor(private readonly db: Pick<PrismaClient, "$queryRawUnsafe">, private readonly fixtureMode = false) {}
  async modeForGame(rawGame: CatalogueGameScope = "ALL"): Promise<CatalogueMode> {
    const game = CatalogueGameScopeSchema.parse(rawGame);
    if (this.fixtureMode) return "fixture";
    // Rights are persisted by the administrator. No browser or environment
    // flag can turn an unapproved real source on; check the relevant game.
    const rows = await this.db.$queryRawUnsafe<{ approved: boolean }[]>(`SELECT EXISTS(SELECT 1 FROM "ProviderApproval" pa WHERE pa.source='TCGCSV' AND pa.enabled IS TRUE AND pa.approved_at<=transaction_timestamp() AND ($1::text='ALL' OR pa.game_code::text=$1)) approved`, game);
    return rows[0]?.approved === true ? "live" : "unavailable";
  }
  private async records(game: CatalogueGameScope = "ALL", setCode?: string, mode: CatalogueSourceMode = "fixture"): Promise<CatalogueRecord[]> {
    const scope = catalogueScopeSql(game, setCode, mode);
    const rows = await this.db.$queryRawUnsafe<unknown[]>(`SELECT ${catalogueColumns} ${catalogueFrom} WHERE ${scope.where} ORDER BY v.id`, ...scope.values);
    return rows.map(row => CatalogueRecordSchema.parse(row));
  }
  private async points(id: string, mode: CatalogueSourceMode): Promise<InsightPoint[]> {
    if (mode === "fixture") return this.db.$queryRawUnsafe<InsightPoint[]>(`SELECT source,currency,quote_type,source_scope,value_cents::text,to_char(as_of AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as_of FROM "PricePoint" WHERE variant_id=$1::uuid AND source='SYNTHETIC:v1' ORDER BY as_of`, id);
    const scope = catalogueScopeSql("ALL", undefined, mode);
    // Repeat the approved game predicate at the price read, not just at
    // resolving the variant. A deactivated provider cannot leak old prices.
    return this.db.$queryRawUnsafe<InsightPoint[]>(`SELECT pp.source,pp.currency,pp.quote_type,pp.source_scope,pp.value_cents::text,to_char(pp.as_of AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as_of ${catalogueFrom} JOIN "PricePoint" pp ON pp.variant_id=v.id WHERE ${scope.where} AND v.id=$1::uuid AND pp.source='TCGCSV' AND pp.currency='USD' AND pp.quote_type='MARKET' AND pp.source_scope='FINISH' AND pp.as_of<=transaction_timestamp() ORDER BY pp.as_of`, id);
  }
  private current(points: readonly InsightPoint[], now: number, mode: CatalogueSourceMode) {
    const eligible = points.filter(p => p.source === sourceValue(mode) && p.currency === "USD" && p.source_scope === "FINISH" && p.quote_type === quoteValue(mode) && Date.parse(p.as_of) <= now);
    const latest = eligible.at(-1);
    // Unknown on the most recent snapshot is not permission to substitute an
    // older populated quote, alternate finish, or condition.
    if (!latest || latest.value_cents === null) return null;
    return { source: latest.source, currency: "USD" as const, quote_type: latest.quote_type, source_scope: latest.source_scope, as_of: latest.as_of,
      value: { amount_cents: latest.value_cents, currency: "USD" as const }, freshness: now - Date.parse(latest.as_of) > 86400000 ? "STALE" as const : "CURRENT" as const,
      condition_specific: false, realizable_sale_value: false };
  }
  async browse(input: unknown = {}) {
    const game = CatalogueQuerySchema.parse(input).game;
    // In fixture mode enter the same bounded query synchronously to preserve
    // the in-flight count coalescer. Live mode first checks source approval.
    const mode = this.fixtureMode ? "fixture" : await this.modeForGame(game);
    if (mode === "unavailable") return { ...browseCatalogue([], input), ...catalogueStatus(mode) };
    const sql = cataloguePageSql(input, mode);
    const [count, rows] = await Promise.all([
      publicCount(this.db, sql.count, sql.countValues),
      this.db.$queryRawUnsafe<unknown[]>(sql.page, ...sql.values),
    ]);
    // Unicode fixture parity uses its bounded authored corpus only. Real
    // catalogue search/sort remain SQL-paginated even with non-ASCII names.
    if (mode === "fixture" && count[0]!.unicode_fallback) return { ...browseCatalogue(await this.records(sql.query.game, undefined, mode), input), ...catalogueStatus(mode) };
    return { query: sql.query, cleared_facets: sql.cleared_facets, total: count[0]!.total,
      rows: rows.map(row => publicCard(CatalogueRecordSchema.parse(row))), ...catalogueStatus(mode) };
  }
  async detail(id: string, now = Date.now()) {
    IdSchema.parse(id);
    const mode = this.fixtureMode ? "fixture" : "live";
    const scope = catalogueScopeSql("ALL", undefined, mode);
    const row = (await this.db.$queryRawUnsafe<unknown[]>(`SELECT ${catalogueColumns} ${catalogueFrom} WHERE ${scope.where} AND v.id=$1::uuid LIMIT 1`, id))[0];
    if (!row) throw new Error("NOT_FOUND");
    const record = CatalogueRecordSchema.parse(row);
    return { ...publicCard(record), reference: this.current(await this.points(record.id, mode), now, mode), ...catalogueStatus(mode) };
  }
  async history(id: string, from: string, to: string) {
    const detail = await this.detail(id);
    const mode = detail.mode === "fixture" ? "fixture" : "live";
    const observations = await this.points(id, mode);
    // For live quotes keep only the actual latest record per day (even null).
    // A newer unknown reference cannot silently revive an old value.
    const latestByDay = new Map<string, InsightPoint>();
    if (mode === "live") for (const point of observations) latestByDay.set(point.as_of.slice(0, 10), point);
    return { variant_id: id, days: priceHistory(mode === "live" ? [...latestByDay.values()] : observations, from, to), ...catalogueStatus(mode) };
  }
  async movers(from: string, to: string, rawGame: CatalogueGameScope = "ALL") {
    const empty = rankMovers([], from, to);
    const game = CatalogueGameScopeSchema.parse(rawGame);
    const mode = this.fixtureMode ? "fixture" : await this.modeForGame(game);
    if (mode === "unavailable") return { ...empty, game, byId: {}, ...catalogueStatus(mode) };
    if (mode === "live") return this.dailyMovers(from, to, game);
    const scope = catalogueScopeSql(game);
    type MoverCard = { name: string; game: Game };
    const byId: Record<string, MoverCard> = {};
    const moverCardSchema = CatalogueRecordSchema.pick({ id: true, name: true, game: true });
    const rawRows = await this.db.$queryRawUnsafe<unknown[]>(`SELECT v.id,c.name,c.game_code game ${catalogueFrom} WHERE ${scope.where} ORDER BY v.id`, ...scope.values);
    const rows = rawRows.map(row => moverCardSchema.parse(row));
    if (rows.length === 0) return { ...empty, game: scope.game, byId, ...catalogueStatus(mode) };
    const values = [...scope.values];
    const bind = (value: string) => { values.push(value); return `$${values.length}::timestamptz`; };
    const start = bind(new Date(from).toISOString());
    const end = bind(new Date(to).toISOString());
    // The authored fixture ranking compares exact millisecond windows.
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
    return { ...rankMovers(rankingInput, from, to), game: scope.game, byId, ...catalogueStatus(mode) };
  }
  private async dailyMovers(from: string, to: string, game: CatalogueGameScope) {
    const fromDay = new Date(from).toISOString().slice(0, 10), toDay = new Date(to).toISOString().slice(0, 10);
    if (toDay <= fromDay) throw new Error("VALIDATION");
    const scope = catalogueScopeSql(game, undefined, "live");
    const values = [...scope.values, `${fromDay}T00:00:00Z`, `${toDay}T00:00:00Z`];
    const start = `$${scope.values.length + 1}::timestamptz`, end = `$${scope.values.length + 2}::timestamptz`;
    type DailyRow = { id: string; name: string; game: Game; reason: string | null; delta_cents: string | null; percent_basis_points: string | null; baseline_as_of: string | null; current_as_of: string | null; group_total: number };
    // Rank inside the database. A live corpus can be hundreds of thousands
    // of variants; sample exclusions and cap the delivered ranked rows. Each
    // UTC day uses the last actual observation, including a null latest price.
    const selected = await this.db.$queryRawUnsafe<DailyRow[]>(`
      WITH variants AS MATERIALIZED (
        SELECT v.id,c.name,c.game_code game ${catalogueFrom} WHERE ${scope.where}
      ), observations AS MATERIALIZED (
        SELECT DISTINCT ON (pp.variant_id,(pp.as_of AT TIME ZONE 'UTC')::date)
          pp.variant_id,(pp.as_of AT TIME ZONE 'UTC')::date AS quote_day,pp.as_of,pp.value_cents
        FROM "PricePoint" pp JOIN variants v ON pp.variant_id=v.id
        WHERE pp.source='TCGCSV' AND pp.currency='USD' AND pp.quote_type='MARKET' AND pp.source_scope='FINISH'
          AND ((pp.as_of>=${start} AND pp.as_of<${start}+interval '24 hours') OR (pp.as_of>=${end} AND pp.as_of<${end}+interval '24 hours'))
          AND pp.as_of<=transaction_timestamp()
        ORDER BY pp.variant_id,(pp.as_of AT TIME ZONE 'UTC')::date,pp.as_of DESC,pp.id
      ), scored AS (
        SELECT v.id,v.name,v.game,a.as_of baseline_as_of,b.as_of current_as_of,
          CASE WHEN a.value_cents IS NULL THEN 'MISSING_BASELINE' WHEN b.value_cents IS NULL THEN 'MISSING_CURRENT' WHEN a.value_cents=0 THEN 'ZERO_BASELINE' ELSE NULL END reason,
          b.value_cents-a.value_cents delta_value,
          trunc((b.value_cents-a.value_cents)::numeric*10000/nullif(a.value_cents,0)) percent_value
        FROM variants v
        LEFT JOIN observations a ON a.variant_id=v.id AND a.quote_day=(${start} AT TIME ZONE 'UTC')::date
        LEFT JOIN observations b ON b.variant_id=v.id AND b.quote_day=(${end} AT TIME ZONE 'UTC')::date
      ), counted AS MATERIALIZED (
        SELECT *,count(*) OVER (PARTITION BY (reason IS NULL))::int group_total FROM scored
      ), selected AS (
        (SELECT * FROM counted WHERE reason IS NULL ORDER BY percent_value DESC,id LIMIT ${LIVE_MOVERS_LIMIT})
        UNION ALL
        (SELECT * FROM counted WHERE reason IS NOT NULL ORDER BY id LIMIT ${LIVE_MOVERS_LIMIT})
      )
      SELECT id,name,game,reason,delta_value::text delta_cents,percent_value::text percent_basis_points,
        to_char(baseline_as_of AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') baseline_as_of,
        to_char(current_as_of AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') current_as_of,group_total
      FROM selected ORDER BY (reason IS NOT NULL),percent_value DESC NULLS LAST,id
    `, ...values);
    const byId: Record<string, { name: string; game: Game }> = {};
    const rows: { id: string; delta_cents: string; percent_basis_points: string; baseline_as_of: string; current_as_of: string }[] = [];
    const excluded: { id: string; reason: string }[] = [];
    let total_ranked = 0, total_excluded = 0;
    for (const row of selected) {
      byId[row.id] = { name: row.name, game: row.game };
      if (row.reason !== null) { excluded.push({ id: row.id, reason: row.reason }); total_excluded = row.group_total; }
      else {
        if (row.delta_cents === null || row.percent_basis_points === null || row.baseline_as_of === null || row.current_as_of === null) throw new Error("INCOMPLETE_MOVER");
        rows.push({ id: row.id, delta_cents: row.delta_cents, percent_basis_points: row.percent_basis_points, baseline_as_of: row.baseline_as_of, current_as_of: row.current_as_of });
        total_ranked = row.group_total;
      }
    }
    return { from: fromDay, to: toDay, timezone: "UTC", rounding: "TRUNCATE_TOWARD_ZERO_BASIS_POINTS", comparison: "UTC_DAY_LATEST_MARKET", rows, excluded, total_ranked, total_excluded, byId, game, ...catalogueStatus("live") };
  }
  // Default to observed live days, not the synthetic January fixture dates
  // or an invented quote at today's midnight.
  async moversWindow(game: CatalogueGameScope = "ALL") {
    const mode = this.fixtureMode ? "fixture" : await this.modeForGame(game);
    if (mode === "fixture") return { from: "2026-01-01T00:00:00Z", to: "2026-01-07T00:00:00Z", mode };
    const scope = catalogueScopeSql(game, undefined, "live");
    // Seek latest and previous distinct day directly by the source/as_of
    // index instead of sorting every historical PricePoint for every card.
    const latestQuery = `SELECT to_char(pp.as_of AT TIME ZONE 'UTC','YYYY-MM-DD') AS quote_day ${catalogueFrom} JOIN "PricePoint" pp ON pp.variant_id=v.id WHERE ${scope.where} AND pp.source='TCGCSV' AND pp.currency='USD' AND pp.quote_type='MARKET' AND pp.source_scope='FINISH' AND pp.as_of<=transaction_timestamp()`;
    const latest = mode === "live" ? (await this.db.$queryRawUnsafe<{ quote_day: string }[]>(`${latestQuery} ORDER BY pp.as_of DESC LIMIT 1`, ...scope.values))[0] : undefined;
    const end = latest?.quote_day ?? new Date().toISOString().slice(0, 10);
    const previous = latest ? (await this.db.$queryRawUnsafe<{ quote_day: string }[]>(`${latestQuery} AND pp.as_of<$${scope.values.length + 1}::timestamptz ORDER BY pp.as_of DESC LIMIT 1`, ...scope.values, `${end}T00:00:00Z`))[0] : undefined;
    const start = previous?.quote_day ?? new Date(Date.parse(end) - 86400000).toISOString().slice(0, 10);
    return { from: `${start}T00:00:00Z`, to: `${end}T00:00:00Z`, mode };
  }
  async sets(rawGame: CatalogueGameScope = "ALL") {
    const game = CatalogueGameScopeSchema.parse(rawGame);
    const mode = this.fixtureMode ? "fixture" : await this.modeForGame(game);
    if (mode === "unavailable") return { game, rows: [], ...catalogueStatus(mode) };
    const scope = catalogueScopeSql(game, undefined, mode);
    const label = mode === "live" ? `,min(c.gameplay_fields->>'set_name') set_name` : "";
    const rows = await this.db.$queryRawUnsafe<{ game: Game; set_code: string; count: number; set_name?: string | null }[]>(`SELECT c.game_code game,p.set_code,count(*)::int count${label} ${catalogueFrom} WHERE ${scope.where} GROUP BY c.game_code,p.set_code ORDER BY c.game_code,p.set_code`, ...scope.values);
    return { game: scope.game, rows, ...catalogueStatus(mode) };
  }
  private async setTargets(identity: string) {
    const separator = identity.indexOf(":");
    const game = GameSchema.safeParse(identity.slice(0, separator));
    const setCode = identity.slice(separator + 1);
    if (separator < 1 || !game.success || !setCode || setCode.length > 100) throw new Error("NOT_FOUND");
    const mode = this.fixtureMode ? "fixture" : await this.modeForGame(game.data);
    if (mode === "unavailable") throw new Error("NOT_FOUND");
    const rows = await this.records(game.data, setCode, mode);
    if (!rows.length) throw new Error("NOT_FOUND");
    // Latest compatible reference only; null quotes must stay unknown.
    const scope = catalogueScopeSql(game.data, setCode, mode);
    const now = Date.now();
    const latest = await this.db.$queryRawUnsafe<(InsightPoint & { variant_id: string })[]>(`SELECT DISTINCT ON (pp.variant_id) pp.variant_id,pp.source,pp.currency,pp.quote_type,pp.source_scope,pp.value_cents::text,to_char(pp.as_of AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as_of ${catalogueFrom} JOIN "PricePoint" pp ON pp.variant_id=v.id WHERE ${scope.where} AND pp.source='${sourceValue(mode)}' AND pp.currency='USD' AND pp.source_scope='FINISH' AND pp.quote_type='${quoteValue(mode)}' AND pp.as_of<$${scope.values.length + 1}::timestamptz ORDER BY pp.variant_id,pp.as_of DESC`, ...scope.values, new Date(now + 1).toISOString());
    const byId = new Map(latest.map(point => [point.variant_id, point]));
    const targets = rows.map(row => {
      const point = byId.get(row.id);
      const ref = this.current(point ? [point] : [], now, mode);
      return { id: row.id, printing_id: row.printing_id, language: row.language, finish: row.finish, is_promo: row.is_promo, reference_cents: ref?.freshness === "CURRENT" ? ref.value.amount_cents : null };
    });
    return { rows, targets, mode };
  }
  async completion(identity: string, options: { mode: "PRINTINGS" | "ALL_FINISHES"; include_promos: boolean }, owned: Readonly<Record<string, number>>) {
    const { targets, mode } = await this.setTargets(identity);
    return { model: setCompletion(targets, owned, options),
      owned_eligible_variants: setCompletion(targets, owned, { ...options, mode: "ALL_FINISHES" }).owned_targets,
      ...catalogueStatus(mode) };
  }
  async set(identity: string, options = { mode: "PRINTINGS" as "PRINTINGS" | "ALL_FINISHES", include_promos: false }) {
    const { rows, targets, mode } = await this.setTargets(identity);
    // Public denominator only. Never query holdings here.
    return { identity, targets: rows.map(publicCard), completion: setCompletion(targets, {}, options), owned_scope: "NOT_REQUESTED", ...catalogueStatus(mode) };
  }
}
