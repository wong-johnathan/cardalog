import { randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import { database } from "../schema/fixtures";

// Migrator-only synthetic ciphertext fixture, NOT an encryption or key-expiry
// test. Runs on a real disposable PostgreSQL server. A current-clock view must
// stop returning rows even when the transaction began before the cutoff.
test("B8 retained SQL view denies within a transaction that spans its deadline", async () => {
  const db = await database();
  const subject = randomUUID();
  try {
    await db.c.query('INSERT INTO "User"(id,disabled_at) VALUES ($1,clock_timestamp())', [subject]);
    await db.c.query("BEGIN");
    await db.c.query(`INSERT INTO "DeletionRecord"(subject_id,phase,effective_deleted_at,purge_at)
      SELECT $1,'DELETED_COMPLETE',completed,(completed AT TIME ZONE 'UTC'+interval '6 months') AT TIME ZONE 'UTC'
      FROM (SELECT ((clock_timestamp()+interval '1 second') AT TIME ZONE 'UTC'-interval '6 months') AT TIME ZONE 'UTC' completed) s`, [subject]);
    await db.c.query(`INSERT INTO "RetainedEvidence"
      SELECT subject_id,'SYNTHETIC',$2,$3,'NON_SECURITY_FIXTURE',purge_at FROM "DeletionRecord" WHERE subject_id=$1`,
    [subject, randomUUID(), Buffer.from("NON_SECURITY_TEST_CIPHERTEXT")]);
    const visible = async () => (await db.c.query<{ n: number }>('SELECT count(*)::int n FROM "ReadableRetainedEvidence" WHERE subject_id=$1', [subject])).rows[0]!.n;
    expect(await visible()).toBe(1);
    // Fixed bounded wait belongs to this foreground test, not a background timer.
    await db.c.query("SELECT pg_sleep(1.05)");
    expect((await db.c.query<{ expired: boolean }>('SELECT clock_timestamp() >= purge_at expired FROM "DeletionRecord" WHERE subject_id=$1', [subject])).rows[0]!.expired).toBe(true);
    expect(await visible()).toBe(0);
    // Physical cleanup is independent; the raw encrypted row may still exist.
    expect((await db.c.query<{ n: number }>('SELECT count(*)::int n FROM "RetainedEvidence" WHERE subject_id=$1', [subject])).rows[0]!.n).toBe(1);
  } finally { await db.close(); }
});
