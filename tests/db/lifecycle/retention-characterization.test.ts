import { expect, test } from "vitest";
import { randomUUID } from "node:crypto";
import { database } from "../schema/fixtures";

test.each([
  ["2023-08-31T12:34:56.123456Z", "2024-02-29T12:34:56.123456Z"],
  ["2024-08-31T12:34:56.123456Z", "2025-02-28T12:34:56.123456Z"],
  ["2024-02-29T00:00:00.000001Z", "2024-08-29T00:00:00.000001Z"],
  ["2024-12-31T23:59:59.999999Z", "2025-06-30T23:59:59.999999Z"],
])("existing DB calendar constraint clamps in UTC, preserves microseconds despite non-UTC session (%s)", async (completed, expected) => {
  const db = await database();
  try {
    await db.c.query("SET TIME ZONE 'America/Los_Angeles'");
    const id = randomUUID();
    await db.c.query('INSERT INTO "User"(id,disabled_at) VALUES ($1,clock_timestamp())', [id]);
    await db.c.query(`INSERT INTO "DeletionRecord"(subject_id,phase,effective_deleted_at,purge_at)
      VALUES ($1,'DELETED_COMPLETE',$2::timestamptz,($2::timestamptz AT TIME ZONE 'UTC'+interval '6 months') AT TIME ZONE 'UTC')`, [id, completed]);
    const rows = await db.c.query(`SELECT to_char(purge_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') cutoff FROM "DeletionRecord" WHERE subject_id=$1`, [id]);
    expect(rows.rows).toEqual([{ cutoff: expected }]);
    await expect(db.c.query('UPDATE "DeletionRecord" SET purge_at=purge_at+interval \'1 microsecond\' WHERE subject_id=$1', [id])).rejects.toThrow();
  } finally { await db.close(); }
});

test("legacy view denies already-expired rows without cleanup but still uses transaction-start time", async () => {
  const db = await database();
  try {
    const id = randomUUID();
    // Synthetic ciphertext bytes only: no key service/encryption/security proof.
    await db.c.query('INSERT INTO "User"(id,disabled_at) VALUES ($1,clock_timestamp())', [id]);
    await db.c.query("BEGIN");
    await db.c.query(`INSERT INTO "DeletionRecord"(subject_id,phase,effective_deleted_at,purge_at)
      SELECT $1,'DELETED_COMPLETE',t,(t AT TIME ZONE 'UTC'+interval '6 months') AT TIME ZONE 'UTC'
      FROM (SELECT clock_timestamp()-interval '7 months' t) s`, [id]);
    await db.c.query(`INSERT INTO "RetainedEvidence" SELECT subject_id,'SYNTHETIC',$2,$3,'NON_SECURITY_FIXTURE',purge_at FROM "DeletionRecord" WHERE subject_id=$1`, [id, randomUUID(), Buffer.from("SYNTHETIC_CIPHERTEXT_ONLY")]);

    const state = (await db.c.query(`SELECT
      (SELECT count(*)::int FROM "ReadableRetainedEvidence" WHERE subject_id=$1) legacy_visible,
      (SELECT count(*)::int FROM "RetainedEvidence" WHERE subject_id=$1 AND purge_at>clock_timestamp()) current_clock_visible,
      (SELECT count(*)::int FROM "RetainedEvidence" WHERE subject_id=$1) raw_rows`, [id])).rows[0];
    expect(state).toEqual({ legacy_visible: 0, current_clock_visible: 0, raw_rows: 1 });
    const definition = (await db.c.query(`SELECT pg_get_viewdef(c.oid) definition FROM pg_class c
      JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=current_schema() AND c.relname='ReadableRetainedEvidence'`)).rows[0].definition as string;
    expect(definition).toContain("clock_timestamp()");
    expect(definition).not.toContain("now()");
    // Characterizes only existing row expiry; NOT full cutoff acceptance.
    // Source inspection shows now() freezes at transaction start.025 must use
    // a current clock for reads begun before and continuing past the deadline.
    await db.c.query("ROLLBACK");
  } finally { await db.close(); }
});
