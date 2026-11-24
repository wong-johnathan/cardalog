import "server-only";
import { z } from "zod";

const decimal = z.string().regex(/^\d+$/);
const nullableDecimal = decimal.nullable();
const replayOutcomes = z.strictObject({
  RUNNING_LIVE: decimal,
  RUNNING_EXPIRED: decimal,
  REQUARANTINED_CURRENT: decimal,
  ACKNOWLEDGED_SUCCESS: decimal,
  SUPERSEDED_UNOBSERVED: decimal,
  UNKNOWN: decimal,
});
const alert = z.enum([
  "REPLAY_GENERATION_MISSING",
  "REPLAY_AUDIT_DRIFT",
  "QUEUE_COUNTER_STATE_DRIFT",
  "OBJECT_FINISH_EVIDENCE_MISSING",
  "OBJECT_FINISH_EVIDENCE_DRIFT",
  "REPLAY_LEASE_EXPIRED",
  "OBJECT_QUARANTINED",
  "REPORT_UNAVAILABLE",
]);
const ObjectCleanupReportSchema = z.strictObject({
  contract: z.literal("OBJECT_CLEANUP_REPORT_V1"),
  snapshot_at: z.string().datetime({ offset: true }),
  report_status: z.literal("COMPLETE"),
  storage_completeness: z.literal("UNKNOWN_EXTERNAL"),
  queue: z.strictObject({
    states: z.strictObject({ PENDING: decimal, RUNNING: decimal, DONE: decimal, QUARANTINED: decimal, INVALID: decimal }),
    quarantined_by_error: z.strictObject({ TRANSIENT: decimal, UNAVAILABLE: decimal, INVARIANT_FAILURE: decimal, INVALID: decimal }),
    oldest_intent_age_seconds: z.strictObject({ TRANSIENT: nullableDecimal, UNAVAILABLE: nullableDecimal, INVARIANT_FAILURE: nullableDecimal, INVALID: nullableDecimal }),
    quarantine_duration_status: z.literal("UNKNOWN"),
  }),
  replay: z.strictObject({
    reasons: z.strictObject({ ADAPTER_RECOVERED: decimal, INVENTORY_RECONCILED: decimal, FALSE_INVARIANT_CORRECTED: decimal, INVALID: decimal }),
    outcomes: replayOutcomes,
    reason_outcomes: z.strictObject({
      ADAPTER_RECOVERED: replayOutcomes,
      INVENTORY_RECONCILED: replayOutcomes,
      FALSE_INVARIANT_CORRECTED: replayOutcomes,
      INVALID: replayOutcomes,
    }),
    live_count: decimal,
    expired_count: decimal,
    oldest_live_age_seconds: nullableDecimal,
    oldest_overdue_seconds: nullableDecimal,
  }),
  finish: z.strictObject({ RUNNER_VERIFIED_ACK: decimal, UNKNOWN: decimal }),
  reconciliation: z.strictObject({
    missing_generation_count: decimal,
    missing_generation_queue_count: decimal,
    audit_drift_count: decimal,
    queue_counter_state_drift_count: decimal,
    finish_evidence_missing_count: decimal,
    finish_evidence_drift_count: decimal,
  }),
  alerts: z.array(alert).max(8),
});

export type ObjectCleanupReport = z.infer<typeof ObjectCleanupReportSchema>;

export function parseObjectCleanupReport(input: unknown): ObjectCleanupReport {
  const parsed = ObjectCleanupReportSchema.safeParse(input);
  if (!parsed.success || Buffer.byteLength(JSON.stringify(input), "utf8") > 65_536) throw new Error("REPORT_SCHEMA_INVALID");
  return parsed.data;
}

type QueryResult = Readonly<{ rows: readonly Record<string, unknown>[] }>;
type ReportClient = Readonly<{ query(sql: string): Promise<QueryResult>; release(): void }>;
type ReportPool = Readonly<{ connect(): Promise<ReportClient> }>;
export type ObjectCleanupReportResult =
  | Readonly<{ report: ObjectCleanupReport; exitCode: 0 | 2 }>
  | Readonly<{ error: "REPORT_UNAVAILABLE"; exitCode: 3 }>;

export async function runObjectCleanupReport(pool: ReportPool): Promise<ObjectCleanupReportResult> {
  let client: ReportClient | undefined;
  try {
    client = await pool.connect();
    await client.query("BEGIN READ ONLY ISOLATION LEVEL READ COMMITTED");
    await client.query("SET LOCAL statement_timeout='3s'");
    await client.query("SET LOCAL lock_timeout='1s'");
    const result = await client.query("SELECT retention_report_object_cleanup_v1() result");
    const report = parseObjectCleanupReport(result.rows[0]?.result);
    await client.query("COMMIT");
    return { report, exitCode: report.alerts.length === 0 ? 0 : 2 };
  } catch {
    if (client) await client.query("ROLLBACK").catch(() => undefined);
    return { error: "REPORT_UNAVAILABLE", exitCode: 3 };
  } finally {
    client?.release();
  }
}
