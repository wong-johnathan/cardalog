import "server-only";
import type { PrismaClient } from "../generated/prisma/client";
import type { InventoryActor } from "./service";
import { calculateInventoryValuation } from "../../../finance/valuation";
import type { InventoryReference, ValuationPosition } from "../../contracts/inventory";
import { GameSchema, type Game } from "../../contracts/common";
import { ZodError } from "zod";
import { parseCollectionGame } from "./http";
import { ACTIVE_GAME_CODES } from "../../games";

export type SourceRule = Readonly<{ enabled: boolean; rights: "VERIFIED" | "UNVERIFIED" | "DENIED" }>;
export type ReferencePolicy = Readonly<Partial<Record<string, Readonly<Partial<Record<"SCRYFALL" | "TCGCSV", SourceRule>>>>>>;
// A human clearance, not PROVIDER_AUDIT or an environment flag, is required to
// change these defaults. Constructor injection below is for explicit fixtures.
export const productionReferencePolicy: ReferencePolicy = Object.freeze(Object.fromEntries(
  ["MTG", "POKEMON", "GA", "RIFTBOUND", "LORCANA"].map(game => [game, Object.freeze({
    SCRYFALL: Object.freeze({ enabled: false, rights: "UNVERIFIED" as const }),
    TCGCSV: Object.freeze({ enabled: false, rights: "UNVERIFIED" as const }),
  })]),
));
// Card and Variant aliases in the following server-owned SQL fragments are
// fixed (c, v). A quote may enter a read projection only when its exact
// variant has a validated TCGCSV identity AND the same game's private-use
// approval is currently enabled in PostgreSQL. Evidence itself is admin-only.
export const HAS_TCGCSV_VARIANT_SQL = `EXISTS (
  SELECT 1 FROM "SourceIdentity" si
  WHERE si.target_id=v.id AND si.game_code=c.game_code
    AND si.target_kind='VARIANT' AND si.source='TCGCSV'
)`;
export const APPROVED_TCGCSV_VARIANT_SQL = `(
  c.game_code::text IN ('MTG','POKEMON','LORCANA','RIFTBOUND')
  AND EXISTS (
    SELECT 1 FROM "ProviderApproval" pa
    WHERE pa.game_code=c.game_code AND pa.source='TCGCSV' AND pa.enabled
      AND pa.approved_at<=transaction_timestamp()
  )
  AND EXISTS (
    SELECT 1 FROM "SourceIdentity" si
    WHERE si.target_id=v.id AND si.game_code=c.game_code
      AND si.target_kind='VARIANT' AND si.source='TCGCSV'
      AND si.source_id ~ '^[1-9][0-9]*:[A-Z_]+$'
      AND split_part(si.source_id,':',2)=v.finish
  )
)`;
const approvedTcgcsvReferencePolicy: ReferencePolicy = Object.freeze(Object.fromEntries(
  ACTIVE_GAME_CODES.map(game => [game, Object.freeze({ TCGCSV: Object.freeze({ enabled: true, rights: "VERIFIED" as const }) })]),
));
// No deployment environment variable or client request selects this policy.
// Pass only the Boolean result of APPROVED_TCGCSV_VARIANT_SQL from the same
// read transaction; fixture policy injection remains explicit in tests.
export function persistedReferencePolicy(approved: boolean): ReferencePolicy {
  return approved ? approvedTcgcsvReferencePolicy : productionReferencePolicy;
}
export type UnavailableReason = "NO_ENABLED_SOURCE" | "RIGHTS_UNVERIFIED" | "NO_QUOTE_FOR_FINISH" | "AMBIGUOUS_QUOTE" | "STALE_ONLY";
export type QuoteRow = { source: string; currency: string; quote_type: string; source_scope: string; value_cents: string | null; as_of: string };
// Preserve PostgreSQL microseconds at freshness/latest boundaries.
function micros(instant: string): bigint {
  const ms = Date.parse(instant);
  if (!Number.isFinite(ms)) throw new Error("INVALID_QUOTE_TIME");
  const fraction = instant.match(/\.(\d+)Z$/)?.[1] ?? "";
  return BigInt(ms) * 1000n + BigInt(fraction.padEnd(6, "0").slice(3, 6));
}
export function selectReference(game: string, finish: string, rows: readonly QuoteRow[], now: number | string, policy: ReferencePolicy = productionReferencePolicy): { reference: InventoryReference | null; reasons: UnavailableReason[] } {
  const rules = Object.entries(policy[game] ?? {});
  const enabled = rules.filter(([, rule]) => rule?.enabled);
  if (!enabled.length) return { reference: null, reasons: rules.some(([, rule]) => rule?.rights !== "VERIFIED") ? ["NO_ENABLED_SOURCE", "RIGHTS_UNVERIFIED"] : ["NO_ENABLED_SOURCE"] };
  if (enabled.some(([, rule]) => rule?.rights !== "VERIFIED")) return { reference: null, reasons: ["RIGHTS_UNVERIFIED"] };
  if (enabled.length !== 1) return { reference: null, reasons: ["AMBIGUOUS_QUOTE"] };
  const source = enabled[0]![0];
  const quoteType = source === "TCGCSV" ? "MARKET" : game !== "MTG" ? null : finish === "NORMAL" ? "USD" : finish === "FOIL" ? "USD_FOIL" : null;
  const candidates = rows.filter(row => row.source === source && row.currency === "USD" && row.quote_type === quoteType && row.source_scope === "FINISH");
  if (!candidates.length) return { reference: null, reasons: ["NO_QUOTE_FOR_FINISH"] };
  const latest = candidates.reduce((a, b) => micros(a.as_of) >= micros(b.as_of) ? a : b);
  const ties = candidates.filter(row => micros(row.as_of) === micros(latest.as_of));
  if (new Set(ties.map(row => row.value_cents)).size !== 1) return { reference: null, reasons: ["AMBIGUOUS_QUOTE"] };
  const age = (typeof now === "number" ? BigInt(now) * 1000n : micros(now)) - micros(latest.as_of);
  if (age < 0n) return { reference: null, reasons: ["NO_QUOTE_FOR_FINISH"] };
  const freshness = age > 86_400_000_000n ? "STALE" : "CURRENT";
  return { reference: { ...latest, freshness, mapping: "EXACT" }, reasons: latest.value_cents === null ? ["NO_QUOTE_FOR_FINISH"] : freshness === "STALE" ? ["STALE_ONLY"] : [] };
}

export class InventoryValuationReader {
  constructor(private readonly db: PrismaClient, private readonly actor: InventoryActor, private readonly policy?: ReferencePolicy) {}
  async read(game?: Game) {
    if (game !== undefined) GameSchema.parse(game);
    // One consistent snapshot of identity, remaining units, quotes and DB time.
    // No mutation kernel/admission is invoked by this read-only path.
    return this.db.$transaction(async tx => {
      const auth = await tx.$queryRawUnsafe<{ id: string }[]>('SELECT s.id FROM "Session" s JOIN "User" u ON u.id=s.user_id WHERE s.id=$1::uuid AND s.user_id=$2::uuid AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp() AND u.disabled_at IS NULL', this.actor.session_id, this.actor.user_id);
      if (!auth.length) throw new Error("FORBIDDEN");
      // Apply the game boundary to the authoritative catalog join before
      // aggregating quantities or fetching quote references.
      const approved = this.policy === undefined ? APPROVED_TCGCSV_VARIANT_SQL : "false";
      const holdings = await tx.$queryRawUnsafe<{ variant_id: string; quantity: string; game_code: string; finish: string; approved: boolean }[]>(`SELECT l.variant_id,SUM(l.quantity)::text quantity,c.game_code,v.finish,${approved} AS approved FROM "Lot" l JOIN "Variant" v ON v.id=l.variant_id JOIN "Printing" p ON p.id=v.printing_id JOIN "Card" c ON c.id=p.card_id WHERE l.user_id=$1::uuid AND l.quantity>0 AND ($2::"GameCode" IS NULL OR c.game_code=$2::"GameCode") GROUP BY l.variant_id,c.game_code,v.finish,v.id ORDER BY l.variant_id`, this.actor.user_id, game ?? null);
      const times = await tx.$queryRawUnsafe<{ now: string }[]>(`SELECT to_char(transaction_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') now`);
      const now = times[0]!.now;
      // A daily history can contain years of observations. In production,
      // resolve the latest exact quote for all approved holdings in one query.
      // PricePoint's unique (variant,source,currency,quote_type,as_of) key
      // means there cannot be tied conflicting exact rows. The selector still
      // sees the latest NULL/future quote, preserving absence and no fallback.
      const approvedIds = this.policy === undefined ? holdings.filter(row => row.approved).map(row => row.variant_id) : [];
      const latest = approvedIds.length ? await tx.$queryRawUnsafe<(QuoteRow & { variant_id: string })[]>(`
        SELECT point.variant_id,point.source,point.currency,point.quote_type,point.source_scope,point.value_cents::text,
          to_char(point.as_of AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as_of
        FROM unnest($1::uuid[]) AS requested(variant_id)
        CROSS JOIN LATERAL (
          SELECT variant_id,source,currency,quote_type,source_scope,value_cents,as_of FROM "PricePoint"
          WHERE variant_id=requested.variant_id AND source='TCGCSV' AND currency='USD' AND quote_type='MARKET' AND source_scope='FINISH'
          ORDER BY as_of DESC LIMIT 1
        ) point`, approvedIds) : [];
      const latestById = new Map(latest.map(({ variant_id, ...point }) => [variant_id, point]));
      const positions: ValuationPosition[] = [];
      const unavailable_reasons: { variant_id: string; reasons: UnavailableReason[] }[] = [];
      for (const holding of holdings) {
        const policy = this.policy ?? persistedReferencePolicy(holding.approved);
        const point = latestById.get(holding.variant_id);
        // Injected fixture policies deliberately evaluate all authored quotes.
        const rows = this.policy !== undefined
          ? await tx.$queryRawUnsafe<QuoteRow[]>(`SELECT source,currency,quote_type,source_scope,value_cents::text,to_char(as_of AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as_of FROM "PricePoint" WHERE variant_id=$1::uuid`, holding.variant_id)
          : point ? [point] : [];
        const { reference, reasons } = selectReference(holding.game_code, holding.finish, rows, now, policy);
        positions.push({ variant_id: holding.variant_id, quantity: Number(holding.quantity), reference });
        if (reasons.length) unavailable_reasons.push({ variant_id: holding.variant_id, reasons });
      }
      return { ...calculateInventoryValuation(positions), unavailable_reasons };
    }, { isolationLevel: "RepeatableRead" });
  }
}
export type ValuationReader = Pick<InventoryValuationReader, "read">;
export async function handleValuationRequest(request: Request, resolve: (request: Request) => Promise<ValuationReader | null>): Promise<Response> {
  const reply = (status: number, body: unknown) => Response.json(body, { status, headers: { "Cache-Control": "private, no-store", Vary: "Cookie", "X-Content-Type-Options": "nosniff" } });
  const fail = (status: number, code: string) => reply(status, { ok: false, error: { code } });
  try {
    const reader = await resolve(request);
    if (!reader) return fail(401, "UNAUTHENTICATED");
    if (request.method !== "GET") return fail(405, "METHOD_NOT_ALLOWED");
    // Collection-only owner read. Caller cannot select another owner or source.
    const query = new URL(request.url).searchParams;
    if ([...query.keys()].some(key => key !== "game")) return fail(422, "VALIDATION");
    const game = parseCollectionGame(query);
    return reply(200, { ok: true, data: await reader.read(game) });
  } catch (error) {
    if (error instanceof ZodError || (error instanceof Error && error.message === "VALIDATION")) return fail(422, "VALIDATION");
    return error instanceof Error && error.message === "FORBIDDEN" ? fail(403, "FORBIDDEN") : fail(503, "UNAVAILABLE");
  }
}
