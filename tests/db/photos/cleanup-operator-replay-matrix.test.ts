import { randomBytes, randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { expect, test, vi } from "vitest";
import { runObjectCleanupReport } from "../../../src/server/lifecycle/cleanup-report";
import { PgRetentionRepository } from "../../../src/server/lifecycle/projection";
import { runPhysicalCleanupReplay, type PhysicalCleanupBackend } from "../../../src/worker/deletion/purge";
import { photosFixture } from "./fixture";

vi.mock("server-only", () => ({}));
const now = "2026-01-01T00:00:00.000001Z";
const options = { allowNonSecurity: true, now: () => now } as const;

type Operator = { role: string; pool: pg.Pool; url: string };
type Reporter = { role: string; pool: pg.Pool };

async function createOperator(f: Awaited<ReturnType<typeof photosFixture>>, registered = true): Promise<Operator> {
  const role = `or_${randomUUID().replaceAll("-", "")}`;
  const password = randomBytes(24).toString("hex");
  await f.db.c.query(`CREATE ROLE "${role}" LOGIN PASSWORD '${password}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`);
  if (registered) await f.db.c.query(`INSERT INTO "${f.db.schema}_guard".command VALUES($1,'PhysicalCleanupReplay.v1','SUBJECT_EFFECT',1)`, [role]);
  await f.db.c.query(`GRANT USAGE ON SCHEMA "${f.db.schema}" TO "${role}"`);
  await f.db.c.query(`GRANT EXECUTE ON FUNCTION retention_replay_object_cleanup_v1(uuid,bigint,uuid,text),retention_authorize_object_cleanup_v1(uuid,uuid,bigint),retention_authorize_object_cleanup_v2(uuid,uuid,bigint),retention_finish_cleanup_v1(uuid,uuid,bigint,boolean,text),retention_finish_object_cleanup_verified_v1(uuid,uuid,bigint),retention_finish_pending_upload_cleanup_verified_v1(uuid,uuid,bigint) TO "${role}"`);
  const url = new URL(process.env.TEST_DATABASE_URL!); url.username = role; url.password = password;
  const pool = new pg.Pool({ connectionString: url.toString(), options: `-c search_path=${f.db.schema}` });
  return { role, pool, url: url.toString() };
}

async function dropOperator(f: Awaited<ReturnType<typeof photosFixture>>, operator: Operator | undefined) {
  if (!operator) return;
  await operator.pool.end();
  await f.db.c.query(`DROP OWNED BY "${operator.role}"`).catch(() => {});
  await f.db.c.query(`DROP ROLE IF EXISTS "${operator.role}"`).catch(() => {});
}

async function createReporter(f: Awaited<ReturnType<typeof photosFixture>>): Promise<Reporter> {
  const role = `rr_${randomUUID().replaceAll("-", "")}`;
  const password = randomBytes(24).toString("hex");
  await f.db.c.query(`CREATE ROLE "${role}" LOGIN PASSWORD '${password}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`);
  await f.db.c.query(`INSERT INTO "${f.db.schema}_guard".command VALUES($1,'PhysicalCleanupReport.v1','SUBJECT_EFFECT',1)`, [role]);
  await f.db.c.query(`GRANT USAGE ON SCHEMA "${f.db.schema}" TO "${role}"`);
  await f.db.c.query(`GRANT EXECUTE ON FUNCTION retention_report_object_cleanup_v1() TO "${role}"`);
  const url = new URL(process.env.TEST_DATABASE_URL!); url.username = role; url.password = password;
  return { role, pool: new pg.Pool({ connectionString: url.toString(), options: `-c search_path=${f.db.schema}` }) };
}

async function dropReporter(f: Awaited<ReturnType<typeof photosFixture>>, reporter: Reporter | undefined) {
  if (!reporter) return;
  await reporter.pool.end();
  await f.db.c.query(`DROP OWNED BY "${reporter.role}"`).catch(() => {});
  await f.db.c.query(`DROP ROLE IF EXISTS "${reporter.role}"`).catch(() => {});
}

async function terminalFixture() {
  const photoId = randomUUID();
  const f = await photosFixture({ seed: async (c, ids) => {
    await c.query(`INSERT INTO "ListingPhoto"(id,listing_id,object_key,position,label,etag,byte_size,finalized_at)
      VALUES($1,$2,$3,0,'replay-matrix','fixture-etag',4,'2026-01-01')`, [photoId, ids.listing, `fixture-final-${photoId}`]);
  } });
  await f.db.c.query(`INSERT INTO "${f.db.schema}_guard".command VALUES($1,'RetentionSweep.v1','SUBJECT_EFFECT',1)`, [f.role]);
  await f.db.c.query(`GRANT EXECUTE ON FUNCTION retention_claim_cleanup_v1(integer),retention_finish_cleanup_v1(uuid,uuid,bigint,boolean,text),retention_finish_object_cleanup_verified_v1(uuid,uuid,bigint),retention_authorize_object_cleanup_v1(uuid,uuid,bigint) TO "${f.role}"`);
  await f.service.save(f.ids.listing, { expected_version: 0, photos: [], idempotency_key: randomUUID() });
  await f.db.c.query('ALTER TABLE "PhysicalCleanupQueue" DISABLE TRIGGER guard_admit');
  await f.db.c.query("UPDATE \"PhysicalCleanupQueue\" SET attempts=4,fence=4,next_attempt=clock_timestamp()-interval '1 second'");
  await f.db.c.query('ALTER TABLE "PhysicalCleanupQueue" ENABLE TRIGGER guard_admit');
  const worker = new PgRetentionRepository(f.pool);
  const [job] = await worker.claimCleanup(1);
  await worker.finishCleanup(job!, false, "UNAVAILABLE");
  const [queue] = (await f.db.c.query<{ id: string; cutoff: Date }>('SELECT id,cutoff FROM "PhysicalCleanupQueue" WHERE opaque_ref=$1', [photoId])).rows;
  return { f, worker, photoId, queue: queue! };
}

async function setQueue(f: Awaited<ReturnType<typeof photosFixture>>, id: string, sql: string, values: unknown[] = []) {
  await f.db.c.query('ALTER TABLE "PhysicalCleanupQueue" DISABLE TRIGGER guard_admit');
  try {
    await f.db.c.query(`UPDATE "PhysicalCleanupQueue" SET ${sql} WHERE id=$1`, [id, ...values]);
  } finally {
    await f.db.c.query('ALTER TABLE "PhysicalCleanupQueue" ENABLE TRIGGER guard_admit');
  }
}

async function resetTerminal(f: Awaited<ReturnType<typeof photosFixture>>, id: string, photoId: string) {
  await setQueue(f, id, "kind='OBJECT',opaque_ref=$2,state='QUARANTINED',attempts=5,fence=5,run_id=NULL,lease_until=NULL,last_error='UNAVAILABLE'", [photoId]);
}

async function waitForLine(child: ChildProcess, expected: string) {
  let stderr = "";
  child.stderr?.on("data", (chunk) => { stderr += String(chunk); });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`CHILD_TIMEOUT: ${stderr}`)), 15_000);
    child.once("error", reject);
    child.once("exit", (code, signal) => reject(new Error(`CHILD_EXITED_${code}_${signal}: ${stderr}`)));
    child.stdout?.on("data", (chunk) => {
      if (!String(chunk).includes(expected)) return;
      clearTimeout(timer);
      resolve();
    });
  });
}

async function kill(child: ChildProcess) {
  child.kill("SIGKILL");
  await new Promise<void>((resolve) => child.once("exit", () => resolve()));
}

test("operator replay rejects every stale identity, capability and reference image with zero effects", async () => {
  const { f, worker, photoId, queue } = await terminalFixture();
  let operator: Operator | undefined;
  let unregistered: Operator | undefined;
  try {
    operator = await createOperator(f);
    unregistered = await createOperator(f, false);
    const replay = new PgRetentionRepository(operator.pool);
    const request = () => randomUUID();
    const call = (id = queue.id, fence = "5", reason = "ADAPTER_RECOVERED") =>
      operator!.pool.query("SELECT retention_replay_object_cleanup_v1($1::uuid,$2::bigint,$3::uuid,$4::text)", [id, fence, request(), reason]);
    const assertZeroAudit = async () => {
      expect((await f.db.c.query('SELECT count(*)::int n FROM "PhysicalCleanupReplayAudit"')).rows[0].n).toBe(0);
      expect((await f.db.c.query('SELECT count(*)::int n FROM "PhysicalCleanupQueue"')).rows[0].n).toBe(1);
    };

    await expect(call(randomUUID())).rejects.toThrow();
    await expect(call(queue.id, "4")).rejects.toThrow();
    await expect(call(queue.id, "5", "free text")).rejects.toThrow();
    await expect(f.pool.query("SELECT retention_replay_object_cleanup_v1($1::uuid,$2::bigint,$3::uuid,$4::text)", [queue.id, "5", request(), "ADAPTER_RECOVERED"])).rejects.toThrow();
    await expect(unregistered.pool.query("SELECT retention_replay_object_cleanup_v1($1::uuid,$2::bigint,$3::uuid,$4::text)", [queue.id, "5", request(), "ADAPTER_RECOVERED"])).rejects.toThrow();
    await assertZeroAudit();

    for (const mutation of [
      "kind='CIPHERTEXT'",
      "state='PENDING'",
      "opaque_ref=upper(opaque_ref)",
      "attempts=4",
      "run_id=gen_random_uuid()",
      "lease_until=clock_timestamp()+interval '1 minute'",
    ]) {
      await setQueue(f, queue.id, mutation);
      await expect(call()).rejects.toThrow();
      await assertZeroAudit();
      await resetTerminal(f, queue.id, photoId);
    }

    await f.db.c.query('ALTER TABLE "ListingPhoto" DISABLE TRIGGER guard_admit');
    await f.db.c.query(`INSERT INTO "ListingPhoto"(id,listing_id,object_key,position,label,etag,byte_size,finalized_at)
      VALUES($1,$2,$3,0,'reappeared','fixture-etag',4,'2026-01-01')`, [photoId, f.ids.listing, `reappeared-${photoId}`]);
    await f.db.c.query('ALTER TABLE "ListingPhoto" ENABLE TRIGGER guard_admit');
    await expect(call()).rejects.toThrow();
    await assertZeroAudit();
    await f.db.c.query('ALTER TABLE "ListingPhoto" DISABLE TRIGGER guard_admit');
    await f.db.c.query('DELETE FROM "ListingPhoto" WHERE id=$1', [photoId]);
    await f.db.c.query('ALTER TABLE "ListingPhoto" ENABLE TRIGGER guard_admit');

    const authorizedRequest = request();
    const authorized = await replay.replayObjectCleanup({ id: queue.id, expected_fence: "5", request_id: authorizedRequest, reason: "ADAPTER_RECOVERED" });
    await expect(replay.replayObjectCleanup({
      id: queue.id, expected_fence: "5", request_id: authorizedRequest, reason: "INVENTORY_RECONCILED",
    })).rejects.toThrow();
    expect((await f.db.c.query('SELECT count(*)::int n FROM "PhysicalCleanupReplayAudit" WHERE request_id=$1', [authorizedRequest])).rows[0].n).toBe(1);
    await f.db.c.query('ALTER TABLE "PhysicalCleanupReplayAudit" DISABLE TRIGGER guard_admit');
    await f.db.c.query('ALTER TABLE "PhysicalCleanupReplayAudit" DISABLE TRIGGER immutable_evidence');
    await f.db.c.query('UPDATE "PhysicalCleanupReplayAudit" SET run_id=$1 WHERE queue_id=$2', [randomUUID(), queue.id]);
    await f.db.c.query('ALTER TABLE "PhysicalCleanupReplayAudit" ENABLE TRIGGER immutable_evidence');
    await f.db.c.query('ALTER TABLE "PhysicalCleanupReplayAudit" ENABLE TRIGGER guard_admit');
    await expect(replay.authorizeObjectCleanup(authorized)).rejects.toThrow();
    await expect(replay.finishCleanup(authorized, true)).rejects.toThrow();
    expect((await f.db.c.query('SELECT state,fence::text,attempts FROM "PhysicalCleanupQueue" WHERE id=$1', [queue.id])).rows)
      .toEqual([{ state: "RUNNING", fence: "6", attempts: 5 }]);
    await expect(operator.pool.query('UPDATE "PhysicalCleanupQueue" SET state=\'PENDING\' WHERE id=$1', [queue.id])).rejects.toThrow();
    await expect(operator.pool.query('DELETE FROM "PhysicalCleanupReplayAudit" WHERE queue_id=$1', [queue.id])).rejects.toThrow();
    expect(await worker.claimCleanup(1)).toEqual([]);
  } finally {
    await dropOperator(f, unregistered);
    await dropOperator(f, operator);
    await f.close();
  }
}, 30000);

test("operator process death, expiry, invalid receipt and finish ACK loss require distinct audited generations", async () => {
  const { f, worker, photoId, queue } = await terminalFixture();
  let operator: Operator | undefined;
  let reporter: Reporter | undefined;
  let child: ChildProcess | undefined;
  try {
    operator = await createOperator(f);
    reporter = await createReporter(f);
    const replay = new PgRetentionRepository(operator.pool);
    const request1 = randomUUID();
    child = spawn(join(process.cwd(), "node_modules/.bin/tsx"), [fileURLToPath(new URL("./helpers/replay-process-child.ts", import.meta.url))], {
      env: {
        ...process.env,
        NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --conditions=react-server`.trim(),
        CHILD_DB: operator.url,
        CHILD_SCHEMA: f.db.schema,
        CHILD_QUEUE: queue.id,
        CHILD_FENCE: "5",
        CHILD_REQUEST: request1,
        CHILD_REASON: "ADAPTER_RECOVERED",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    await waitForLine(child, "REPLAYED");
    await kill(child);
    child = undefined;
    const first = (await f.db.c.query<{ run_id: string; fence: string }>('SELECT run_id,fence::text FROM "PhysicalCleanupQueue" WHERE id=$1', [queue.id])).rows[0]!;
    expect((await f.db.c.query('SELECT state,attempts,fence::text FROM "PhysicalCleanupQueue" WHERE id=$1', [queue.id])).rows)
      .toEqual([{ state: "RUNNING", attempts: 5, fence: "6" }]);
    expect((await f.db.c.query(`SELECT
      count(*) FILTER (WHERE q.state='RUNNING')::int active_replays,
      count(*) FILTER (WHERE q.lease_until<=clock_timestamp())::int expired_replay_leases,
      (max(extract(epoch FROM clock_timestamp()-a.replayed_at))>=0) replay_age_nonnegative,
      count(*) FILTER (WHERE a.replay_fence<>q.fence OR a.run_id<>q.run_id)::int generation_mismatches
      FROM "PhysicalCleanupReplayAudit" a JOIN "PhysicalCleanupQueue" q ON q.id=a.queue_id
      WHERE a.queue_id=$1`, [queue.id])).rows[0]).toEqual({
      active_replays: 1, expired_replay_leases: 0, replay_age_nonnegative: true, generation_mismatches: 0,
    });
    expect(await runObjectCleanupReport(reporter.pool)).toMatchObject({
      exitCode: 0,
      report: { replay: { live_count: "1", expired_count: "0" } },
    });

    await setQueue(f, queue.id, "lease_until=clock_timestamp(),next_attempt=clock_timestamp()-interval '1 second'");
    expect(await runObjectCleanupReport(reporter.pool)).toMatchObject({
      exitCode: 2,
      report: {
        replay: { live_count: "0", expired_count: "1", oldest_overdue_seconds: "0" },
        alerts: expect.arrayContaining(["REPLAY_LEASE_EXPIRED"]),
      },
    });
    expect((await f.db.c.query(`SELECT count(*)::int terminal_count,
      count(*) FILTER (WHERE lease_until<=clock_timestamp())::int expired_replay_leases
      FROM "PhysicalCleanupQueue" WHERE state='RUNNING' AND attempts=5`)).rows[0])
      .toEqual({ terminal_count: 1, expired_replay_leases: 1 });
    expect(await worker.claimCleanup(1)).toEqual([]);
    expect((await f.db.c.query('SELECT state,run_id,lease_until,attempts,fence::text,last_error FROM "PhysicalCleanupQueue" WHERE id=$1', [queue.id])).rows)
      .toEqual([{ state: "QUARANTINED", run_id: null, lease_until: null, attempts: 5, fence: "6", last_error: "INVARIANT_FAILURE" }]);
    expect((await f.db.c.query(`SELECT state,last_error,count(*)::int terminal_count,
      (max(extract(epoch FROM clock_timestamp()-cutoff))>=0) oldest_age_nonnegative
      FROM "PhysicalCleanupQueue" WHERE kind='OBJECT' AND state='QUARANTINED'
      GROUP BY state,last_error`)).rows).toEqual([
      { state: "QUARANTINED", last_error: "INVARIANT_FAILURE", terminal_count: 1, oldest_age_nonnegative: true },
    ]);
    await expect(replay.replayObjectCleanup({ id: queue.id, expected_fence: "5", request_id: request1, reason: "ADAPTER_RECOVERED" })).rejects.toThrow();
    await expect(replay.finishCleanup({ id: queue.id, run_id: first.run_id, fence: first.fence }, true)).rejects.toThrow();

    const versions = new Set(["legacy", "current"]);
    let removes = 0;
    const invalidBackend: PhysicalCleanupBackend = {
      evidence: "NON_SECURITY_TEST_DOUBLE", readiness: async () => true,
      remove: async (job, nonce) => {
        removes += 1;
        return { id: job.id, opaque_ref: randomUUID(), kind: job.kind, nonce, deleted: true, observed_at: now, proof: "MISMATCHED_HANDLE" };
      },
      verify: async () => true,
    };
    const request2 = randomUUID();
    expect(await runPhysicalCleanupReplay(replay, invalidBackend, {
      id: queue.id, expected_fence: "6", request_id: request2, reason: "INVENTORY_RECONCILED",
    }, options)).toMatchObject({ claimed: 1, completed: 0, failed: 1 });
    expect(removes).toBe(1);
    expect([...versions]).toEqual(["legacy", "current"]);
    expect((await f.db.c.query(`SELECT state,attempts,fence::text,last_error,
      extract(epoch FROM clock_timestamp()-cutoff)>=0 oldest_nonnegative
      FROM "PhysicalCleanupQueue" WHERE id=$1`, [queue.id])).rows)
      .toEqual([{ state: "QUARANTINED", attempts: 5, fence: "7", last_error: "INVARIANT_FAILURE", oldest_nonnegative: true }]);

    await f.db.c.query('ALTER TABLE "ListingPhoto" DISABLE TRIGGER guard_admit');
    await f.db.c.query(`INSERT INTO "ListingPhoto"(id,listing_id,object_key,position,label,etag,byte_size,finalized_at)
      VALUES($1,$2,$3,0,'reappeared','fixture-etag',4,'2026-01-01')`, [photoId, f.ids.listing, `reappeared-${photoId}`]);
    await f.db.c.query('ALTER TABLE "ListingPhoto" ENABLE TRIGGER guard_admit');
    await expect(replay.replayObjectCleanup({ id: queue.id, expected_fence: "7", request_id: randomUUID(), reason: "ADAPTER_RECOVERED" })).rejects.toThrow();
    await f.db.c.query('ALTER TABLE "ListingPhoto" DISABLE TRIGGER guard_admit');
    await f.db.c.query('DELETE FROM "ListingPhoto" WHERE id=$1', [photoId]);
    await f.db.c.query('ALTER TABLE "ListingPhoto" ENABLE TRIGGER guard_admit');

    let dropAck = true;
    const ackDroppingRepository = {
      replayObjectCleanup: replay.replayObjectCleanup.bind(replay),
      authorizeObjectCleanupV2: replay.authorizeObjectCleanupV2.bind(replay),
      finishPendingUploadCleanup: replay.finishPendingUploadCleanup.bind(replay),
      finishCleanup: async (...args: Parameters<PgRetentionRepository["finishCleanup"]>) => {
        await replay.finishCleanup(...args);
        if (args[1] && dropAck) { dropAck = false; throw new Error("INJECTED_FINISH_ACK_LOSS"); }
      },
    };
    const completeBackend: PhysicalCleanupBackend = {
      evidence: "NON_SECURITY_TEST_DOUBLE", readiness: async () => true,
      remove: async (job, nonce) => {
        removes += 1;
        versions.clear();
        return { id: job.id, opaque_ref: job.opaque_ref, kind: job.kind, nonce, deleted: true, observed_at: now, proof: "SYNTHETIC_FRESH_LEGACY_CURRENT_ABSENCE" };
      },
      verify: async () => versions.size === 0,
    };
    const request3 = randomUUID();
    await expect(runPhysicalCleanupReplay(ackDroppingRepository, completeBackend, {
      id: queue.id, expected_fence: "7", request_id: request3, reason: "ADAPTER_RECOVERED",
    }, options)).rejects.toThrow();
    expect([...versions]).toEqual([]);
    expect((await f.db.c.query('SELECT state,attempts,fence::text,run_id,lease_until,last_error FROM "PhysicalCleanupQueue" WHERE id=$1', [queue.id])).rows)
      .toEqual([{ state: "DONE", attempts: 5, fence: "8", run_id: expect.any(String), lease_until: null, last_error: null }]);
    expect(await worker.claimCleanup(1)).toEqual([]);
    expect(removes).toBe(2);

    const reconciliation = (await f.db.c.query(`SELECT
      count(*)::int audit_count,count(DISTINCT replay_fence)::int distinct_fences,
      min(replay_fence)::text min_fence,max(replay_fence)::text max_fence,
      count(*) FILTER (WHERE reason='ADAPTER_RECOVERED')::int adapter_recovered,
      count(*) FILTER (WHERE reason='INVENTORY_RECONCILED')::int inventory_reconciled
      FROM "PhysicalCleanupReplayAudit" WHERE queue_id=$1`, [queue.id])).rows[0];
    expect(reconciliation).toEqual({ audit_count: 3, distinct_fences: 3, min_fence: "6", max_fence: "8", adapter_recovered: 2, inventory_reconciled: 1 });
    expect((await f.db.c.query(`SELECT count(*)::int mismatches FROM "PhysicalCleanupReplayAudit"
      WHERE queue_id=$1 AND replay_fence<>prior_fence+1`, [queue.id])).rows[0].mismatches).toBe(0);
    expect((await f.db.c.query(`WITH latest AS (
      SELECT DISTINCT ON (queue_id) queue_id,replay_fence,run_id,replayed_at
      FROM "PhysicalCleanupReplayAudit" ORDER BY queue_id,replay_fence DESC
    ) SELECT count(*) FILTER (WHERE q.state='DONE')::int replay_success,
      count(*) FILTER (WHERE q.state='QUARANTINED')::int replay_requarantined,
      count(*) FILTER (WHERE q.fence<>l.replay_fence OR q.run_id<>l.run_id)::int latest_generation_mismatches,
      (max(extract(epoch FROM clock_timestamp()-l.replayed_at))>=0) replay_age_nonnegative
      FROM latest l JOIN "PhysicalCleanupQueue" q ON q.id=l.queue_id WHERE q.id=$1`, [queue.id])).rows[0]).toEqual({
      replay_success: 1, replay_requarantined: 0, latest_generation_mismatches: 0, replay_age_nonnegative: true,
    });
    expect((await f.db.c.query('SELECT count(*)::int n FROM "PhysicalCleanupQueue" WHERE id=$1', [queue.id])).rows[0].n).toBe(1);
    expect(await runObjectCleanupReport(reporter.pool)).toMatchObject({
      exitCode: 0,
      report: {
        finish: { RUNNER_VERIFIED_ACK: "1", UNKNOWN: "0" },
        replay: {
          outcomes: { RUNNING_LIVE: "0", RUNNING_EXPIRED: "0", REQUARANTINED_CURRENT: "0", ACKNOWLEDGED_SUCCESS: "1", SUPERSEDED_UNOBSERVED: "2", UNKNOWN: "0" },
          reason_outcomes: {
            ADAPTER_RECOVERED: { ACKNOWLEDGED_SUCCESS: "1", SUPERSEDED_UNOBSERVED: "1" },
            INVENTORY_RECONCILED: { ACKNOWLEDGED_SUCCESS: "0", SUPERSEDED_UNOBSERVED: "1" },
          },
        },
        alerts: [],
      },
    });
    expect((await f.db.c.query('SELECT count(*)::int n FROM "PhysicalCleanupObjectFinishEvidence" WHERE queue_id=$1', [queue.id])).rows[0].n).toBe(1);
  } finally {
    if (child) await kill(child).catch(() => {});
    await dropOperator(f, operator);
    await dropReporter(f, reporter);
    await f.close();
  }
}, 30000);
