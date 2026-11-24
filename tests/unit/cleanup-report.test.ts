import { expect, test, vi } from "vitest";
import { parseObjectCleanupReport, runObjectCleanupReport } from "../../src/server/lifecycle/cleanup-report";

vi.mock("server-only", () => ({}));

const emptyReport = {
  contract: "OBJECT_CLEANUP_REPORT_V1",
  snapshot_at: "2026-01-01T00:00:00.000001Z",
  report_status: "COMPLETE",
  storage_completeness: "UNKNOWN_EXTERNAL",
  queue: {
    states: { PENDING: "0", RUNNING: "0", DONE: "0", QUARANTINED: "0", INVALID: "0" },
    quarantined_by_error: { TRANSIENT: "0", UNAVAILABLE: "0", INVARIANT_FAILURE: "0", INVALID: "0" },
    oldest_intent_age_seconds: { TRANSIENT: null, UNAVAILABLE: null, INVARIANT_FAILURE: null, INVALID: null },
    quarantine_duration_status: "UNKNOWN",
  },
  replay: {
    reasons: { ADAPTER_RECOVERED: "0", INVENTORY_RECONCILED: "0", FALSE_INVARIANT_CORRECTED: "0", INVALID: "0" },
    outcomes: { RUNNING_LIVE: "0", RUNNING_EXPIRED: "0", REQUARANTINED_CURRENT: "0", ACKNOWLEDGED_SUCCESS: "0", SUPERSEDED_UNOBSERVED: "0", UNKNOWN: "0" },
    reason_outcomes: {
      ADAPTER_RECOVERED: { RUNNING_LIVE: "0", RUNNING_EXPIRED: "0", REQUARANTINED_CURRENT: "0", ACKNOWLEDGED_SUCCESS: "0", SUPERSEDED_UNOBSERVED: "0", UNKNOWN: "0" },
      INVENTORY_RECONCILED: { RUNNING_LIVE: "0", RUNNING_EXPIRED: "0", REQUARANTINED_CURRENT: "0", ACKNOWLEDGED_SUCCESS: "0", SUPERSEDED_UNOBSERVED: "0", UNKNOWN: "0" },
      FALSE_INVARIANT_CORRECTED: { RUNNING_LIVE: "0", RUNNING_EXPIRED: "0", REQUARANTINED_CURRENT: "0", ACKNOWLEDGED_SUCCESS: "0", SUPERSEDED_UNOBSERVED: "0", UNKNOWN: "0" },
      INVALID: { RUNNING_LIVE: "0", RUNNING_EXPIRED: "0", REQUARANTINED_CURRENT: "0", ACKNOWLEDGED_SUCCESS: "0", SUPERSEDED_UNOBSERVED: "0", UNKNOWN: "0" },
    },
    live_count: "0", expired_count: "0", oldest_live_age_seconds: null, oldest_overdue_seconds: null,
  },
  finish: { RUNNER_VERIFIED_ACK: "0", UNKNOWN: "0" },
  reconciliation: {
    missing_generation_count: "0", missing_generation_queue_count: "0", audit_drift_count: "0",
    queue_counter_state_drift_count: "0", finish_evidence_missing_count: "0", finish_evidence_drift_count: "0",
  },
  alerts: [],
} as const;

test("bounded cleanup report accepts only the fixed redacted aggregate contract", () => {
  expect(parseObjectCleanupReport(emptyReport)).toEqual(emptyReport);
  expect(() => parseObjectCleanupReport({ ...emptyReport, queue_id: "raw-id" })).toThrow("REPORT_SCHEMA_INVALID");
  expect(() => parseObjectCleanupReport({ ...emptyReport, report_status: "PARTIAL" })).toThrow("REPORT_SCHEMA_INVALID");
  expect(() => parseObjectCleanupReport({ ...emptyReport, padding: "raw-key-sentinel".repeat(7000) })).toThrow("REPORT_SCHEMA_INVALID");
  expect(() => parseObjectCleanupReport({ ...emptyReport, alerts: Array(9).fill("OBJECT_QUARANTINED") })).toThrow("REPORT_SCHEMA_INVALID");
});

test("report wrapper uses one read-only snapshot and maps alarms and failures to fixed exit states", async () => {
  const queries: string[] = [];
  const client = {
    query: vi.fn(async (sql: string): Promise<{ rows: Record<string, unknown>[] }> => {
      queries.push(sql);
      if (sql.startsWith("SELECT retention_report")) return { rows: [{ result: emptyReport }] };
      return { rows: [] };
    }),
    release: vi.fn(),
  };
  const pool = { connect: vi.fn(async () => client) };
  await expect(runObjectCleanupReport(pool as never)).resolves.toEqual({ report: emptyReport, exitCode: 0 });
  expect(queries).toEqual([
    "BEGIN READ ONLY ISOLATION LEVEL READ COMMITTED",
    "SET LOCAL statement_timeout='3s'",
    "SET LOCAL lock_timeout='1s'",
    "SELECT retention_report_object_cleanup_v1() result",
    "COMMIT",
  ]);

  const alarm = { ...emptyReport, alerts: ["OBJECT_QUARANTINED"] };
  client.query.mockImplementation(async (sql: string): Promise<{ rows: Record<string, unknown>[] }> => sql.startsWith("SELECT retention_report") ? { rows: [{ result: alarm }] } : { rows: [] });
  await expect(runObjectCleanupReport(pool as never)).resolves.toEqual({ report: alarm, exitCode: 2 });

  client.query.mockRejectedValueOnce(new Error("sentinel-raw-key"));
  await expect(runObjectCleanupReport(pool as never)).resolves.toEqual({ error: "REPORT_UNAVAILABLE", exitCode: 3 });
  expect(JSON.stringify(await runObjectCleanupReport({ connect: async () => { throw new Error("sentinel-connection"); } } as never))).not.toContain("sentinel");
  expect(client.release).toHaveBeenCalledTimes(3);
});
