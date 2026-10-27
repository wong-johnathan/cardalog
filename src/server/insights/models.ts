import "server-only";
import type { Money } from "../../contracts/common";
export type InsightPoint = Readonly<{ source: string; currency: string; quote_type: string; source_scope: string; as_of: string; value_cents: string | null }>;
const money = (n: bigint): Money => ({ amount_cents: n.toString(), currency: "USD" });
function cents(p: InsightPoint | null): bigint | null {
  if (!p || p.value_cents === null || !/^(0|[1-9][0-9]*)$/.test(p.value_cents)) return null;
  return BigInt(p.value_cents);
}
const semantics = (p: InsightPoint) => JSON.stringify([p.source, p.currency, p.quote_type, p.source_scope]);
export function priceHistory(points: readonly InsightPoint[], from: string, to: string) {
  const start = Date.parse(from), end = Date.parse(to);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || !Number.isFinite(start) || !Number.isFinite(end) || end < start || end - start > 366 * 86400000) throw new Error("VALIDATION");
  let prior: string | null = null;
  return Array.from({ length: Math.round((end - start) / 86400000) + 1 }, (_, i) => {
    const day = new Date(start + i * 86400000).toISOString().slice(0, 10);
    const rows = points.filter(p => p.as_of.slice(0, 10) === day).sort((a, b) => a.as_of < b.as_of ? -1 : a.as_of > b.as_of ? 1 : 0);
    const usd = rows.filter(p => p.currency === "USD" && p.source_scope === "FINISH" && cents(p) !== null);
    const keys = new Set(usd.map(semantics));
    const key = usd[0] ? semantics(usd[0]) : null;
    const reason = !rows.length ? "MISSING_DAY" : !usd.length ? rows.some(p => p.currency !== "USD") ? "NON_USD" : "UNAVAILABLE" : keys.size > 1 ? "INCOMPARABLE" : prior && prior !== key ? "SEMANTICS_CHANGED" : null;
    if (key && keys.size === 1) prior = key;
    // A segment break is explicit. Consumers must not connect across gaps or
    // semantic changes; no point is synthesized for a missing day.
    return { day, timezone: "UTC" as const, break_before: reason !== null, reason, points: keys.size > 1 ? [] : usd.map(p => ({ ...p, value: money(cents(p)!) })) };
  });
}
export function rankMovers(items: readonly { id: string; baseline: InsightPoint | null; current: InsightPoint | null }[], from: string, to: string) {
  const start = Date.parse(from), end = Date.parse(to);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) throw new Error("VALIDATION");
  const rows: { id: string; delta_cents: string; percent_basis_points: string }[] = [];
  const excluded: { id: string; reason: string }[] = [];
  for (const item of items) {
    const { baseline: a, current: b } = item;
    const av = cents(a), bv = cents(b);
    const reason = !a || av === null ? "MISSING_BASELINE" : !b || bv === null ? "MISSING_CURRENT" : av === 0n ? "ZERO_BASELINE"
      : a.currency !== "USD" || b.currency !== "USD" || a.source_scope !== "FINISH" || semantics(a) !== semantics(b) ? "INCOMPARABLE"
      : Date.parse(a.as_of) !== start || Date.parse(b.as_of) !== end ? "WINDOW_MISMATCH" : null;
    if (reason) { excluded.push({ id: item.id, reason }); continue; }
    const delta = bv! - av!;
    rows.push({ id: item.id, delta_cents: delta.toString(), percent_basis_points: (delta * 10000n / av!).toString() });
  }
  rows.sort((a, b) => BigInt(a.percent_basis_points) > BigInt(b.percent_basis_points) ? -1 : BigInt(a.percent_basis_points) < BigInt(b.percent_basis_points) ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  return { from, to, timezone: "UTC", rounding: "TRUNCATE_TOWARD_ZERO_BASIS_POINTS", rows, excluded };
}
export type CompletionTarget = Readonly<{ id: string; printing_id: string; finish: string; language: string; is_promo: boolean; reference_cents: string | null }>;
export function setCompletion(targets: readonly CompletionTarget[], owned: Readonly<Record<string, number>>, options: { mode: "PRINTINGS" | "ALL_FINISHES"; include_promos: boolean }) {
  const eligible = targets.filter(t => t.language === "en" && (options.include_promos || !t.is_promo));
  const groups = new Map<string, CompletionTarget[]>();
  for (const row of eligible) { const key = options.mode === "PRINTINGS" ? row.printing_id : row.id; groups.set(key, [...(groups.get(key) ?? []), row]); }
  const missing: { id: string; eligible_variants: string[]; estimate: Money | null }[] = [];
  let owned_targets = 0, sum = 0n, missing_price_targets = 0;
  for (const [id, rows] of [...groups].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
    if (rows.some(r => (owned[r.id] ?? 0) > 0)) { owned_targets++; continue; }
    const quotes = rows.flatMap(r => r.reference_cents !== null && /^(0|[1-9][0-9]*)$/.test(r.reference_cents) ? [BigInt(r.reference_cents)] : []);
    const cheapest = quotes.length ? quotes.reduce((a, b) => a < b ? a : b) : null;
    if (cheapest === null) missing_price_targets++; else sum += cheapest;
    missing.push({ id, eligible_variants: rows.map(r => r.id).sort(), estimate: cheapest === null ? null : money(cheapest) });
  }
  return { ...options, language: "en", estimate_policy: "LOWEST_ELIGIBLE_CURRENT_REFERENCE_PER_MISSING_TARGET", denominator: groups.size, owned_targets, percent_basis_points: groups.size ? (BigInt(owned_targets) * 10000n / BigInt(groups.size)).toString() : null, missing, known_missing_subtotal: money(sum), missing_price_targets };
}
