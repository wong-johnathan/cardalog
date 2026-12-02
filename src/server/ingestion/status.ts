import "server-only";
import { ACTIVE_GAME_CODES, type ActiveGameCode } from "../../games";
import type { PrismaClient } from "../generated/prisma/client";

type StatusRow = {
  game_code: ActiveGameCode;
  enabled: boolean;
  approved_at: string | null;
  cursor: string | null;
  snapshot_version: string | null;
  status: string | null;
  started_at: string | null;
  completed_at: string | null;
  attempted_count: number | null;
  accepted_count: number | null;
  quarantine_count: number | null;
  retried_count: number | null;
  last_error: string | null;
  lease_until: string | null;
};
type CountRow = { game_code: ActiveGameCode; variants: number; printings: number; priced_variants: number; latest_quote: string | null };
export type SyncStatus = Readonly<StatusRow & {
  variants: number;
  printings: number;
  priced_variants: number;
  latest_quote: string | null;
  state: "DISABLED" | "WAITING" | "COMPLETE" | "IN_PROGRESS" | "NEEDS_RETRY";
}>;

// The view is restricted to approved TCGCSV game partitions. Never serialize
// approval references, private holdings, a job's internal UUID, or error text.
export async function readTcgcsvStatus(db: Pick<PrismaClient, "$transaction">): Promise<readonly SyncStatus[]> {
  return db.$transaction(async tx => {
    const statuses = await tx.$queryRawUnsafe<StatusRow[]>(
      `SELECT game_code,enabled,to_char(approved_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') approved_at,
        cursor,snapshot_version,status,to_char(started_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') started_at,
        to_char(completed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') completed_at,
        attempted_count,accepted_count,quarantine_count,retried_count,last_error,
        to_char(lease_until AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') lease_until FROM "TCGCSVSyncStatus"`
    );
    const counts = await tx.$queryRawUnsafe<CountRow[]>(`
      SELECT c.game_code, count(DISTINCT v.id)::int variants, count(DISTINCT p.id)::int printings,
        (count(DISTINCT v.id) FILTER (WHERE q.value_cents IS NOT NULL))::int priced_variants,
        to_char((max(q.as_of) FILTER (WHERE q.value_cents IS NOT NULL)) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') latest_quote
      FROM "SourceIdentity" s JOIN "Variant" v ON v.id=s.target_id
        JOIN "Printing" p ON p.id=v.printing_id JOIN "Card" c ON c.id=p.card_id
        JOIN "ProviderApproval" a ON a.game_code=c.game_code AND a.source='TCGCSV' AND a.enabled
      LEFT JOIN LATERAL (SELECT x.as_of,x.value_cents FROM "PricePoint" x
        WHERE x.variant_id=v.id AND x.source='TCGCSV' AND x.currency='USD'
          AND x.quote_type='MARKET' AND x.source_scope='FINISH' ORDER BY x.as_of DESC LIMIT 1) q ON TRUE
      WHERE s.game_code=c.game_code AND s.source='TCGCSV' AND s.target_kind='VARIANT'
      GROUP BY c.game_code`);
    return ACTIVE_GAME_CODES.map(game => {
      const status = statuses.find(row => row.game_code === game);
      const count = counts.find(row => row.game_code === game);
      const fields: StatusRow = status ?? {
        game_code: game, enabled: false, approved_at: null, cursor: null, snapshot_version: null, status: null,
        started_at: null, completed_at: null, attempted_count: null, accepted_count: null,
        quarantine_count: null, retried_count: null, last_error: null, lease_until: null,
      };
      const state: SyncStatus["state"] = !fields.enabled ? "DISABLED"
        : !fields.cursor && !fields.status ? "WAITING"
        : fields.cursor?.startsWith("DONE:") ? "COMPLETE"
        : fields.last_error || (fields.lease_until && Date.parse(fields.lease_until) < Date.now()) ? "NEEDS_RETRY"
        : "IN_PROGRESS";
      return {
        ...fields,
        // Keep only coarse errors; the status view is not a diagnostic SQL log.
        last_error: fields.last_error ? "SYNC_ERROR" : null,
        variants: count?.variants ?? 0, printings: count?.printings ?? 0, priced_variants: count?.priced_variants ?? 0, latest_quote: count?.latest_quote ?? null,
        state,
      };
    });
  }, { isolationLevel: "RepeatableRead" });
}
