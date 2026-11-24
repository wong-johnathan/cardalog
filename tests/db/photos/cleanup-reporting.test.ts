import { randomBytes, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import pg from "pg";
import { expect, test, vi } from "vitest";
import { PgRetentionRepository } from "../../../src/server/lifecycle/projection";
import { runObjectCleanupReport } from "../../../src/server/lifecycle/cleanup-report";
import { runPhysicalCleanupBatch, type PhysicalCleanupBackend } from "../../../src/worker/deletion/purge";
import { photosFixture } from "./fixture";

vi.mock("server-only", () => ({}));
const now = "2026-01-01T00:00:00.000001Z";
const options = { allowNonSecurity: true, now: () => now } as const;

async function reporter(f: Awaited<ReturnType<typeof photosFixture>>, registered = true) {
  const role = `rp_${randomUUID().replaceAll("-", "")}`;
  const password = randomBytes(24).toString("hex");
  await f.db.c.query(`CREATE ROLE "${role}" LOGIN PASSWORD '${password}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`);
  if (registered) await f.db.c.query(`INSERT INTO "${f.db.schema}_guard".command VALUES($1,'PhysicalCleanupReport.v1','SUBJECT_EFFECT',1)`, [role]);
  await f.db.c.query(`GRANT USAGE ON SCHEMA "${f.db.schema}" TO "${role}"`);
  await f.db.c.query(`GRANT EXECUTE ON FUNCTION retention_report_object_cleanup_v1() TO "${role}"`);
  const url = new URL(process.env.TEST_DATABASE_URL!); url.username = role; url.password = password;
  url.searchParams.set("options", `-c search_path=${f.db.schema}`);
  const pool = new pg.Pool({ connectionString: url.toString() });
  return { role, pool, connectionString: url.toString() };
}

async function dropReporter(f: Awaited<ReturnType<typeof photosFixture>>, value: Awaited<ReturnType<typeof reporter>> | undefined) {
  if (!value) return;
  await value.pool.end();
  await f.db.c.query(`DROP OWNED BY "${value.role}"`).catch(() => {});
  await f.db.c.query(`DROP ROLE IF EXISTS "${value.role}"`).catch(() => {});
}

test("registered reporter gets a complete bounded empty read-only snapshot and no raw privileges", async () => {
  const f = await photosFixture();
  let reportRole: Awaited<ReturnType<typeof reporter>> | undefined;
  try {
    reportRole = await reporter(f);
    const state = async () => (await f.db.c.query(`SELECT
      (SELECT coalesce(jsonb_agg(to_jsonb(q) ORDER BY q.id),'[]') FROM "PhysicalCleanupQueue" q) queue_rows,
      (SELECT coalesce(jsonb_agg(to_jsonb(a) ORDER BY a.request_id),'[]') FROM "PhysicalCleanupReplayAudit" a) audit_rows,
      (SELECT coalesce(jsonb_agg(to_jsonb(e) ORDER BY e.queue_id),'[]') FROM "PhysicalCleanupObjectFinishEvidence" e) evidence_rows,
      (SELECT count(*)::int FROM "${f.db.schema}_guard".context) guard_contexts,
      (SELECT count(*)::int FROM "${f.db.schema}_guard".deletion_context) deletion_contexts,
      to_regclass(format('%I._prisma_migrations',$1::text))::text migration_ledger_relation`, [f.db.schema])).rows[0];
    const before = await state();

    const result = await runObjectCleanupReport(reportRole.pool);
    expect(result.exitCode).toBe(0);
    if (!("report" in result)) throw new Error("expected report");
    expect(result.report).toMatchObject({ contract: "OBJECT_CLEANUP_REPORT_V1", report_status: "COMPLETE", storage_completeness: "UNKNOWN_EXTERNAL", alerts: [] });
    expect(result.report?.queue.states).toEqual({ PENDING: "0", RUNNING: "0", DONE: "0", QUARANTINED: "0", INVALID: "0" });
    expect(result.report.queue.oldest_intent_age_seconds).toEqual({ TRANSIENT: null, UNAVAILABLE: null, INVARIANT_FAILURE: null, INVALID: null });
    expect(result.report.replay).toMatchObject({ oldest_live_age_seconds: null, oldest_overdue_seconds: null });
    expect(await runObjectCleanupReport(reportRole.pool)).toMatchObject({ exitCode: 0, report: { alerts: [] } });
    expect(await state()).toEqual(before);
    for (const sql of [
      'SELECT * FROM "PhysicalCleanupQueue"',
      'SELECT * FROM "PhysicalCleanupReplayAudit"',
      'SELECT * FROM "PhysicalCleanupObjectFinishEvidence"',
      'SELECT retention_claim_cleanup_v1(1)',
    ]) await expect(reportRole.pool.query(sql)).rejects.toThrow();
    const privileges = (await f.db.c.query(`SELECT
      has_schema_privilege($1,$2,'USAGE') schema_usage,
      has_schema_privilege($1,$2,'CREATE') schema_create,
      has_table_privilege($1,$3,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') queue_table,
      has_table_privilege($1,$4,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') audit_table,
      has_table_privilege($1,$5,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') evidence_table,
      has_function_privilege($1,$6,'EXECUTE') report_execute,
      has_function_privilege($1,$7,'EXECUTE') claim_execute`, [reportRole.role, f.db.schema,
        `"${f.db.schema}"."PhysicalCleanupQueue"`, `"${f.db.schema}"."PhysicalCleanupReplayAudit"`, `"${f.db.schema}"."PhysicalCleanupObjectFinishEvidence"`,
        `${f.db.schema}.retention_report_object_cleanup_v1()`, `${f.db.schema}.retention_claim_cleanup_v1(integer)`])).rows[0];
    expect(privileges).toEqual({ schema_usage: true, schema_create: false, queue_table: false, audit_table: false, evidence_table: false, report_execute: true, claim_execute: false });
    const exactBoundary = (await f.db.c.query(`SELECT
      (SELECT count(*)::int FROM pg_attribute a JOIN pg_class r ON r.oid=a.attrelid JOIN pg_namespace n ON n.oid=r.relnamespace
       WHERE n.nspname=$2 AND r.relname=ANY($3::text[]) AND a.attnum>0 AND NOT a.attisdropped
        AND (has_column_privilege($1,format('%I.%I',n.nspname,r.relname),a.attname,'SELECT')
          OR has_column_privilege($1,format('%I.%I',n.nspname,r.relname),a.attname,'INSERT,UPDATE,REFERENCES'))) column_grants,
      (SELECT coalesce(array_agg(p.proname||'('||pg_get_function_identity_arguments(p.oid)||')' ORDER BY p.proname),'{}')
       FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname=$2 AND has_function_privilege($1,p.oid,'EXECUTE')) function_grants,
      (SELECT count(*)::int FROM pg_auth_members m JOIN pg_roles member ON member.oid=m.member JOIN pg_roles parent ON parent.oid=m.roleid
       WHERE member.rolname=$1 OR parent.rolname=$1) memberships`,
    [reportRole.role, f.db.schema, ["PhysicalCleanupQueue", "PhysicalCleanupReplayAudit", "PhysicalCleanupObjectFinishEvidence"]])).rows[0];
    expect(exactBoundary).toEqual({ column_grants: 0, function_grants: ["retention_report_object_cleanup_v1()"], memberships: 0 });
    expect((await f.db.c.query('SELECT rolcanlogin,rolsuper,rolcreatedb,rolcreaterole,rolreplication,rolbypassrls FROM pg_roles WHERE rolname=$1',[reportRole.role])).rows[0])
      .toEqual({ rolcanlogin: true, rolsuper: false, rolcreatedb: false, rolcreaterole: false, rolreplication: false, rolbypassrls: false });

    await expect(f.db.c.query(`UPDATE "${f.db.schema}_guard".command SET revision=2 WHERE login=$1 AND command='PhysicalCleanupReport.v1'`, [reportRole.role])).rejects.toThrow();
    await f.db.c.query(`UPDATE "${f.db.schema}_guard".command SET command='RetentionSweep.v1' WHERE login=$1 AND command='PhysicalCleanupReport.v1'`, [reportRole.role]);
    await expect(runObjectCleanupReport(reportRole.pool)).resolves.toEqual({ error: "REPORT_UNAVAILABLE", exitCode: 3 });
    await f.db.c.query(`UPDATE "${f.db.schema}_guard".command SET command='PhysicalCleanupReport.v1' WHERE login=$1 AND command='RetentionSweep.v1'`, [reportRole.role]);

    const command = spawnSync(process.execPath, ["scripts/report-object-cleanup.mjs"], {
      cwd: process.cwd(), encoding: "utf8", env: { ...process.env, CARDALOG_CLEANUP_REPORT_DATABASE_URL: reportRole.connectionString },
    });
    expect(command.status).toBe(0);
    expect(command.stderr).toBe("");
    expect(JSON.parse(command.stdout)).toMatchObject({ contract: "OBJECT_CLEANUP_REPORT_V1", alerts: [] });
  } finally { await dropReporter(f, reportRole); await f.close(); }
});

test("verified OBJECT success atomically records evidence and report never claims external completeness", async () => {
  const photoId = randomUUID();
  const f = await photosFixture({ seed: async (c, ids) => {
    await c.query(`INSERT INTO "ListingPhoto"(id,listing_id,object_key,position,label,etag,byte_size,finalized_at)
      VALUES($1,$2,$3,0,'report-success','fixture-etag',4,'2026-01-01')`, [photoId, ids.listing, `fixture-final-${photoId}`]);
  } });
  let reportRole: Awaited<ReturnType<typeof reporter>> | undefined;
  try {
    await f.db.c.query(`INSERT INTO "${f.db.schema}_guard".command VALUES($1,'RetentionSweep.v1','SUBJECT_EFFECT',1)`, [f.role]);
    await f.db.c.query(`GRANT EXECUTE ON FUNCTION retention_claim_cleanup_v1(integer),retention_finish_cleanup_v1(uuid,uuid,bigint,boolean,text),retention_finish_object_cleanup_verified_v1(uuid,uuid,bigint),retention_authorize_object_cleanup_v1(uuid,uuid,bigint) TO "${f.role}"`);
    await f.service.save(f.ids.listing, { expected_version: 0, photos: [], idempotency_key: randomUUID() });
    const repository = new PgRetentionRepository(f.pool);
    const backend: PhysicalCleanupBackend = {
      evidence: "NON_SECURITY_TEST_DOUBLE", readiness: async () => true,
      remove: async (job, nonce) => ({ id: job.id, kind: job.kind, opaque_ref: job.opaque_ref, nonce, deleted: true, observed_at: now, proof: "SYNTHETIC" }),
      verify: async () => true,
    };
    expect(await runPhysicalCleanupBatch(repository, backend, 1, options)).toMatchObject({ completed: 1, failed: 0 });
    expect((await f.db.c.query('SELECT queue_id,run_id,fence::text,verification_contract FROM "PhysicalCleanupObjectFinishEvidence"')).rows)
      .toEqual([{ queue_id: expect.any(String), run_id: expect.any(String), fence: "1", verification_contract: "RUNNER_RECEIPT_V1" }]);
    await expect(repository.finishCleanup((await f.db.c.query('SELECT id,run_id,fence::text fence,kind,opaque_ref,attempts FROM "PhysicalCleanupQueue"')).rows[0], true)).rejects.toThrow();

    reportRole = await reporter(f);
    const result = await runObjectCleanupReport(reportRole.pool);
    expect(result.exitCode).toBe(0);
    if (!("report" in result)) throw new Error("expected report");
    expect(result.report).toMatchObject({ storage_completeness: "UNKNOWN_EXTERNAL", finish: { RUNNER_VERIFIED_ACK: "1", UNKNOWN: "0" }, alerts: [] });
  } finally { await dropReporter(f, reportRole); await f.close(); }
});

test("queue-first and audit-first reconciliation detects gaps and null-sensitive drift without false historical mismatches", async () => {
  const f = await photosFixture();
  let reportRole: Awaited<ReturnType<typeof reporter>> | undefined;
  try {
    const queues = {
      missing: randomUUID(), intermediate: randomUUID(), future: randomUUID(), wrongRun: randomUUID(),
      quarantine: randomUUID(), early: randomUUID(), pending: randomUUID(), ordinaryDone: randomUUID(),
    };
    const runs = Object.fromEntries(Object.keys(queues).map((key) => [key, randomUUID()])) as Record<keyof typeof queues,string>;
    await f.db.c.query('ALTER TABLE "PhysicalCleanupQueue" DISABLE TRIGGER guard_admit');
    const insertQueue = async (id:string,state:string,fence:number,attempts:number,run:string|null,lease:string|null,lastError:string|null) => {
      await f.db.c.query(`INSERT INTO "PhysicalCleanupQueue"(id,kind,opaque_ref,cutoff,state,next_attempt,run_id,lease_until,fence,attempts,last_error)
        VALUES($1,'OBJECT',$2,clock_timestamp()-interval '10 minutes',$3,clock_timestamp(),$4,$5,$6,$7,$8)`,
      [id,randomUUID(),state,run,lease,fence,attempts,lastError]);
    };
    await insertQueue(queues.missing,"DONE",6,5,runs.missing,null,null);
    await insertQueue(queues.intermediate,"RUNNING",8,5,runs.intermediate,"infinity",null);
    await insertQueue(queues.future,"RUNNING",6,5,runs.future,"infinity",null);
    await insertQueue(queues.wrongRun,"DONE",6,5,runs.wrongRun,null,null);
    await insertQueue(queues.quarantine,"QUARANTINED",6,5,null,null,"UNAVAILABLE");
    await insertQueue(queues.early,"QUARANTINED",3,3,null,null,"INVARIANT_FAILURE");
    await insertQueue(queues.pending,"PENDING",1,1,runs.pending,null,"TRANSIENT");
    await insertQueue(queues.ordinaryDone,"DONE",1,1,runs.ordinaryDone,null,null);
    await f.db.c.query('ALTER TABLE "PhysicalCleanupQueue" ENABLE TRIGGER guard_admit');

    await f.db.c.query('ALTER TABLE "PhysicalCleanupReplayAudit" DISABLE TRIGGER guard_admit');
    const insertAudit = async (queue:string,fence:number,run:string,when:string) => f.db.c.query(`INSERT INTO "PhysicalCleanupReplayAudit"
      (request_id,queue_id,prior_fence,replay_fence,run_id,actor,reason,replayed_at,transaction_id)
      VALUES($1,$2,$3,$4,$5,$6,'ADAPTER_RECOVERED',$7,pg_current_xact_id())`,
    [randomUUID(),queue,fence-1,fence,run,f.role,when]);
    await insertAudit(queues.intermediate,6,randomUUID(),"2026-01-01");
    await insertAudit(queues.intermediate,8,runs.intermediate,"2026-01-01");
    await insertAudit(queues.future,6,runs.future,"infinity");
    await insertAudit(queues.wrongRun,6,randomUUID(),"2026-01-01");
    await insertAudit(queues.quarantine,6,runs.quarantine,"2026-01-01");
    await f.db.c.query('ALTER TABLE "PhysicalCleanupReplayAudit" ENABLE TRIGGER guard_admit');

    await f.db.c.query('ALTER TABLE "PhysicalCleanupObjectFinishEvidence" DISABLE TRIGGER guard_admit');
    for (const [queue,run,fence] of [[queues.wrongRun,runs.wrongRun,6],[queues.ordinaryDone,runs.ordinaryDone,1]] as const) {
      await f.db.c.query(`INSERT INTO "PhysicalCleanupObjectFinishEvidence" VALUES($1,$2,$3,clock_timestamp(),'RUNNER_RECEIPT_V1')`,[queue,run,fence]);
    }
    await f.db.c.query('ALTER TABLE "PhysicalCleanupObjectFinishEvidence" ENABLE TRIGGER guard_admit');

    reportRole = await reporter(f);
    const result = await runObjectCleanupReport(reportRole.pool);
    expect(result.exitCode).toBe(2);
    if (!("report" in result)) throw new Error("expected report");
    expect(result.report.queue.states).toEqual({ PENDING: "1", RUNNING: "2", DONE: "3", QUARANTINED: "2", INVALID: "0" });
    expect(result.report.reconciliation).toEqual({
      missing_generation_count: "3", missing_generation_queue_count: "3", audit_drift_count: "4",
      queue_counter_state_drift_count: "0", finish_evidence_missing_count: "1", finish_evidence_drift_count: "0",
    });
    expect(result.report.finish).toEqual({ RUNNER_VERIFIED_ACK: "2", UNKNOWN: "1" });
    expect(result.report.replay.outcomes).toEqual({ RUNNING_LIVE: "1", RUNNING_EXPIRED: "0", REQUARANTINED_CURRENT: "1", ACKNOWLEDGED_SUCCESS: "0", SUPERSEDED_UNOBSERVED: "1", UNKNOWN: "2" });
    expect(result.report.alerts).toEqual(["OBJECT_FINISH_EVIDENCE_MISSING","OBJECT_QUARANTINED","REPLAY_AUDIT_DRIFT","REPLAY_GENERATION_MISSING"]);
    const command = spawnSync(process.execPath, ["scripts/report-object-cleanup.mjs"], {
      cwd: process.cwd(), encoding: "utf8", env: { ...process.env, CARDALOG_CLEANUP_REPORT_DATABASE_URL: reportRole.connectionString },
    });
    expect(command.status).toBe(2);
    expect(command.stderr).toBe("");
    for (const sentinel of [...Object.values(queues),...Object.values(runs),f.role]) expect(command.stdout).not.toContain(sentinel);
  } finally { await dropReporter(f, reportRole); await f.close(); }
});

test("evidence insertion conflict rolls back DONE and unregistered report access fails closed", async () => {
  const photoId = randomUUID();
  const f = await photosFixture({ seed: async (c, ids) => {
    await c.query(`INSERT INTO "ListingPhoto"(id,listing_id,object_key,position,label,etag,byte_size,finalized_at)
      VALUES($1,$2,$3,0,'atomic-fault','fixture-etag',4,'2026-01-01')`, [photoId, ids.listing, `fixture-final-${photoId}`]);
  } });
  let denied: Awaited<ReturnType<typeof reporter>> | undefined;
  let observed: Awaited<ReturnType<typeof reporter>> | undefined;
  try {
    await f.db.c.query(`INSERT INTO "${f.db.schema}_guard".command VALUES($1,'RetentionSweep.v1','SUBJECT_EFFECT',1)`, [f.role]);
    await f.db.c.query(`GRANT EXECUTE ON FUNCTION retention_claim_cleanup_v1(integer),retention_finish_cleanup_v1(uuid,uuid,bigint,boolean,text),retention_finish_object_cleanup_verified_v1(uuid,uuid,bigint),retention_authorize_object_cleanup_v1(uuid,uuid,bigint) TO "${f.role}"`);
    await f.service.save(f.ids.listing, { expected_version: 0, photos: [], idempotency_key: randomUUID() });
    const repository = new PgRetentionRepository(f.pool);
    const job = (await repository.claimCleanup(1))[0]!;
    await f.db.c.query('ALTER TABLE "ListingPhoto" DISABLE TRIGGER guard_admit');
    await f.db.c.query('DELETE FROM "ListingPhoto" WHERE id=$1',[photoId]);
    await f.db.c.query('ALTER TABLE "ListingPhoto" ENABLE TRIGGER guard_admit');
    await f.db.c.query('ALTER TABLE "PhysicalCleanupObjectFinishEvidence" DISABLE TRIGGER guard_admit');
    await f.db.c.query(`INSERT INTO "PhysicalCleanupObjectFinishEvidence" VALUES($1,$2,$3,clock_timestamp(),'RUNNER_RECEIPT_V1')`,[job.id,randomUUID(),job.fence]);
    await f.db.c.query('ALTER TABLE "PhysicalCleanupObjectFinishEvidence" ENABLE TRIGGER guard_admit');
    await expect(repository.finishCleanup(job,true)).rejects.toThrow();
    expect((await f.db.c.query('SELECT state,run_id,fence::text FROM "PhysicalCleanupQueue" WHERE id=$1',[job.id])).rows)
      .toEqual([{ state: "RUNNING", run_id: job.run_id, fence: job.fence }]);

    denied = await reporter(f,false);
    await expect(runObjectCleanupReport(denied.pool)).resolves.toEqual({ error: "REPORT_UNAVAILABLE", exitCode: 3 });
    await dropReporter(f,denied); denied=undefined;
    observed = await reporter(f);
    const drift = await runObjectCleanupReport(observed.pool);
    expect(drift.exitCode).toBe(2);
    if (!("report" in drift)) throw new Error("expected report");
    expect(drift.report.reconciliation.finish_evidence_drift_count).toBe("1");
    expect(drift.report.alerts).toContain("OBJECT_FINISH_EVIDENCE_DRIFT");
  } finally { await dropReporter(f, denied); await dropReporter(f,observed); await f.close(); }
});

test("corrupt maximum fence is reconciled arithmetically without generation expansion or overflow", async () => {
  const f=await photosFixture();
  let reportRole:Awaited<ReturnType<typeof reporter>>|undefined;
  try {
    await f.db.c.query('ALTER TABLE "PhysicalCleanupQueue" DISABLE TRIGGER guard_admit');
    await f.db.c.query(`INSERT INTO "PhysicalCleanupQueue"(id,kind,opaque_ref,cutoff,state,next_attempt,fence,attempts,last_error)
      VALUES($1,'OBJECT',$2,clock_timestamp(),'QUARANTINED',clock_timestamp(),9223372036854775807,5,'UNAVAILABLE')`,[randomUUID(),randomUUID()]);
    await f.db.c.query('ALTER TABLE "PhysicalCleanupQueue" ENABLE TRIGGER guard_admit');
    reportRole=await reporter(f);
    const result=await runObjectCleanupReport(reportRole.pool);
    expect(result.exitCode).toBe(2);
    if (!("report" in result)) throw new Error("expected report");
    expect(result.report.reconciliation).toMatchObject({missing_generation_count:"9223372036854775802",missing_generation_queue_count:"1"});
    expect(Buffer.byteLength(JSON.stringify(result.report))).toBeLessThanOrEqual(65_536);
  } finally {await dropReporter(f,reportRole);await f.close();}
});

test("migrator-only null finish evidence and duplicate request constraint drift alarm through the real report", async () => {
  const f = await photosFixture();
  let reportRole: Awaited<ReturnType<typeof reporter>> | undefined;
  try {
    const done = randomUUID(), doneRun = randomUUID(), replayed = randomUUID(), duplicateRequest = randomUUID();
    await f.db.c.query('ALTER TABLE "PhysicalCleanupQueue" DISABLE TRIGGER guard_admit');
    await f.db.c.query(`INSERT INTO "PhysicalCleanupQueue"(id,kind,opaque_ref,cutoff,state,next_attempt,run_id,fence,attempts)
      VALUES($1,'OBJECT',$2,clock_timestamp(),'DONE',clock_timestamp(),$3,1,1)`, [done, randomUUID(), doneRun]);
    await f.db.c.query(`INSERT INTO "PhysicalCleanupQueue"(id,kind,opaque_ref,cutoff,state,next_attempt,fence,attempts,last_error)
      VALUES($1,'OBJECT',$2,clock_timestamp(),'QUARANTINED',clock_timestamp(),7,5,'UNAVAILABLE')`, [replayed, randomUUID()]);
    await f.db.c.query('ALTER TABLE "PhysicalCleanupQueue" ENABLE TRIGGER guard_admit');

    await f.db.c.query('ALTER TABLE "PhysicalCleanupObjectFinishEvidence" ALTER COLUMN verification_contract DROP NOT NULL');
    await f.db.c.query('ALTER TABLE "PhysicalCleanupObjectFinishEvidence" DISABLE TRIGGER guard_admit');
    await f.db.c.query('INSERT INTO "PhysicalCleanupObjectFinishEvidence" VALUES($1,$2,1,clock_timestamp(),NULL)', [done, doneRun]);
    await f.db.c.query('ALTER TABLE "PhysicalCleanupObjectFinishEvidence" ENABLE TRIGGER guard_admit');

    await f.db.c.query('ALTER TABLE "PhysicalCleanupReplayAudit" DROP CONSTRAINT "PhysicalCleanupReplayAudit_pkey"');
    await f.db.c.query('ALTER TABLE "PhysicalCleanupReplayAudit" DISABLE TRIGGER guard_admit');
    for (const fence of [6, 7]) await f.db.c.query(`INSERT INTO "PhysicalCleanupReplayAudit"
      (request_id,queue_id,prior_fence,replay_fence,run_id,actor,reason,replayed_at,transaction_id)
      VALUES($1,$2,$3,$4,$5,$6,'ADAPTER_RECOVERED',clock_timestamp(),pg_current_xact_id())`,
    [duplicateRequest, replayed, fence - 1, fence, randomUUID(), f.role]);
    await f.db.c.query('ALTER TABLE "PhysicalCleanupReplayAudit" ENABLE TRIGGER guard_admit');

    reportRole = await reporter(f);
    const result = await runObjectCleanupReport(reportRole.pool);
    expect(result.exitCode).toBe(2);
    if (!("report" in result)) throw new Error("expected report");
    expect(result.report.finish).toEqual({ RUNNER_VERIFIED_ACK: "0", UNKNOWN: "1" });
    // Each family reports both the corrupt row/value and the missing mandatory
    // catalogue invariant; neither defect may compensate for the other.
    expect(result.report.reconciliation).toMatchObject({ audit_drift_count: "2", finish_evidence_drift_count: "2" });
    expect(result.report.alerts).toEqual(expect.arrayContaining(["REPLAY_AUDIT_DRIFT", "OBJECT_FINISH_EVIDENCE_DRIFT"]));
  } finally { await dropReporter(f, reportRole); await f.close(); }
});

test("migrator-only state, audit and finish corruption matrix is structurally red, bounded and redacted", async () => {
  const f = await photosFixture();
  let reportRole: Awaited<ReturnType<typeof reporter>> | undefined;
  try {
    const sentinel = "RAW_KEY_ACTOR_SENTINEL";
    const queues = {
      audit: randomUUID(), wrongKind: randomUUID(), nullRunning: randomUUID(), nullDone: randomUUID(), pendingExceptional: randomUUID(),
      wrongEvidenceRun: randomUUID(), wrongEvidenceFence: randomUUID(), wrongEvidenceContract: randomUUID(), evidencePending: randomUUID(),
    };
    const runs = Object.fromEntries(Object.keys(queues).map((key) => [key, randomUUID()])) as Record<keyof typeof queues, string>;
    await f.db.c.query('ALTER TABLE "PhysicalCleanupQueue" DISABLE TRIGGER guard_admit');
    const insertQueue = (id: string, kind: string, state: string, run: string | null, lease: string | null, fence: number, attempts: number) =>
      f.db.c.query(`INSERT INTO "PhysicalCleanupQueue"(id,kind,opaque_ref,cutoff,state,next_attempt,run_id,lease_until,fence,attempts,last_error)
        VALUES($1,$2,$3,clock_timestamp(),$4,clock_timestamp(),$5,$6,$7,$8,CASE WHEN $4='QUARANTINED' THEN 'UNAVAILABLE' ELSE NULL END)`,
      [id, kind, randomUUID(), state, run, lease, fence, attempts]);
    await insertQueue(queues.audit, "OBJECT", "RUNNING", runs.audit, "infinity", 6, 5);
    await insertQueue(queues.wrongKind, "CIPHERTEXT", "RUNNING", runs.wrongKind, "infinity", 6, 5);
    await insertQueue(queues.nullRunning, "OBJECT", "RUNNING", null, null, 1, 1);
    await insertQueue(queues.nullDone, "OBJECT", "DONE", null, "infinity", 1, 1);
    await insertQueue(queues.pendingExceptional, "OBJECT", "PENDING", null, null, 6, 5);
    for (const key of ["wrongEvidenceRun", "wrongEvidenceFence", "wrongEvidenceContract"] as const) await insertQueue(queues[key], "OBJECT", "DONE", runs[key], null, 1, 1);
    await insertQueue(queues.evidencePending, "OBJECT", "PENDING", null, null, 0, 0);
    await f.db.c.query('ALTER TABLE "PhysicalCleanupQueue" ENABLE TRIGGER guard_admit');

    const auditCorruptionConstraints = (await f.db.c.query<{ conname: string }>(`SELECT conname FROM pg_constraint WHERE conrelid='"PhysicalCleanupReplayAudit"'::regclass AND contype IN ('f','c')`)).rows;
    for (const { conname } of auditCorruptionConstraints) await f.db.c.query(`ALTER TABLE "PhysicalCleanupReplayAudit" DROP CONSTRAINT "${conname}"`);
    await f.db.c.query('ALTER TABLE "PhysicalCleanupReplayAudit" DISABLE TRIGGER guard_admit');
    const insertAudit = (queue: string, prior: number, fence: number, run: string, reason: string, replayedAt = "2026-01-01") =>
      f.db.c.query(`INSERT INTO "PhysicalCleanupReplayAudit"(request_id,queue_id,prior_fence,replay_fence,run_id,actor,reason,replayed_at,transaction_id)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,pg_current_xact_id())`, [randomUUID(), queue, prior, fence, run, sentinel, reason, replayedAt]);
    await insertAudit(randomUUID(), 5, 6, randomUUID(), "ADAPTER_RECOVERED");
    await insertAudit(queues.wrongKind, 5, 6, runs.wrongKind, "ADAPTER_RECOVERED");
    await insertAudit(queues.audit, 4, 6, runs.audit, "ADAPTER_RECOVERED");
    await insertAudit(queues.audit, 5, 7, randomUUID(), sentinel);
    await insertAudit(randomUUID(), 5, 6, randomUUID(), "ADAPTER_RECOVERED", "infinity");
    await f.db.c.query('ALTER TABLE "PhysicalCleanupReplayAudit" ENABLE TRIGGER guard_admit');

    const evidenceConstraints = (await f.db.c.query<{ conname: string }>(`SELECT conname FROM pg_constraint
      WHERE conrelid='"PhysicalCleanupObjectFinishEvidence"'::regclass AND contype IN ('p','f','c')`)).rows;
    for (const { conname } of evidenceConstraints) await f.db.c.query(`ALTER TABLE "PhysicalCleanupObjectFinishEvidence" DROP CONSTRAINT "${conname}"`);
    await f.db.c.query('ALTER TABLE "PhysicalCleanupObjectFinishEvidence" DISABLE TRIGGER guard_admit');
    const insertEvidence = (queue: string, run: string, fence: number, contract: string) =>
      f.db.c.query('INSERT INTO "PhysicalCleanupObjectFinishEvidence" VALUES($1,$2,$3,clock_timestamp(),$4)', [queue, run, fence, contract]);
    await insertEvidence(queues.wrongEvidenceRun, randomUUID(), 1, "RUNNER_RECEIPT_V1");
    await insertEvidence(queues.wrongEvidenceFence, runs.wrongEvidenceFence, 2, "RUNNER_RECEIPT_V1");
    await insertEvidence(queues.wrongEvidenceContract, runs.wrongEvidenceContract, 1, sentinel);
    await insertEvidence(randomUUID(), randomUUID(), 1, "RUNNER_RECEIPT_V1");
    await insertEvidence(queues.evidencePending, randomUUID(), 1, "RUNNER_RECEIPT_V1");
    await insertEvidence(queues.evidencePending, randomUUID(), 2, "RUNNER_RECEIPT_V1");
    await f.db.c.query('ALTER TABLE "PhysicalCleanupObjectFinishEvidence" ENABLE TRIGGER guard_admit');

    reportRole = await reporter(f);
    const result = await runObjectCleanupReport(reportRole.pool);
    expect(result.exitCode).toBe(2);
    if (!("report" in result)) throw new Error("expected report");
    expect(BigInt(result.report.reconciliation.audit_drift_count)).toBeGreaterThan(0n);
    expect(BigInt(result.report.reconciliation.queue_counter_state_drift_count)).toBeGreaterThanOrEqual(3n);
    expect(BigInt(result.report.reconciliation.finish_evidence_drift_count)).toBeGreaterThanOrEqual(6n);
    expect(result.report.alerts).toEqual(expect.arrayContaining(["REPLAY_AUDIT_DRIFT", "QUEUE_COUNTER_STATE_DRIFT", "OBJECT_FINISH_EVIDENCE_DRIFT"]));
    const serialized = JSON.stringify(result.report);
    expect(serialized).not.toContain(sentinel);
    for (const value of [...Object.values(queues), ...Object.values(runs)]) expect(serialized).not.toContain(value);
    const command = spawnSync(process.execPath, ["scripts/report-object-cleanup.mjs"], {
      cwd: process.cwd(), encoding: "utf8", env: { ...process.env, CARDALOG_CLEANUP_REPORT_DATABASE_URL: reportRole.connectionString },
    });
    expect(command.status).toBe(2);
    expect(`${command.stdout}${command.stderr}`).not.toContain(sentinel);
  } finally { await dropReporter(f, reportRole); await f.close(); }
});

test("one-statement report snapshots see atomic finish state before or after commit and repeated polls remain gauges", async () => {
  const f = await photosFixture();
  let reportRole: Awaited<ReturnType<typeof reporter>> | undefined;
  let transactionOpen = false;
  try {
    reportRole = await reporter(f);
    const queue = randomUUID(), run = randomUUID();
    await f.db.c.query('ALTER TABLE "PhysicalCleanupQueue" DISABLE TRIGGER guard_admit');
    await f.db.c.query('ALTER TABLE "PhysicalCleanupObjectFinishEvidence" DISABLE TRIGGER guard_admit');
    await f.db.c.query("BEGIN"); transactionOpen = true;
    await f.db.c.query(`INSERT INTO "PhysicalCleanupQueue"(id,kind,opaque_ref,cutoff,state,next_attempt,run_id,fence,attempts)
      VALUES($1,'OBJECT',$2,clock_timestamp(),'DONE',clock_timestamp(),$3,1,1)`, [queue, randomUUID(), run]);
    await f.db.c.query(`INSERT INTO "PhysicalCleanupObjectFinishEvidence" VALUES($1,$2,1,clock_timestamp(),'RUNNER_RECEIPT_V1')`, [queue, run]);

    const beforeCommit = await runObjectCleanupReport(reportRole.pool);
    expect(beforeCommit).toMatchObject({ exitCode: 0, report: { queue: { states: { DONE: "0" } }, finish: { RUNNER_VERIFIED_ACK: "0", UNKNOWN: "0" }, alerts: [] } });
    await f.db.c.query("COMMIT"); transactionOpen = false;

    const afterCommit = await runObjectCleanupReport(reportRole.pool);
    const repeated = await runObjectCleanupReport(reportRole.pool);
    expect(afterCommit).toMatchObject({ exitCode: 0, report: { queue: { states: { DONE: "1" } }, finish: { RUNNER_VERIFIED_ACK: "1", UNKNOWN: "0" }, alerts: [] } });
    expect(repeated).toMatchObject({ exitCode: 0, report: { queue: { states: { DONE: "1" } }, finish: { RUNNER_VERIFIED_ACK: "1", UNKNOWN: "0" }, alerts: [] } });
  } finally {
    if (transactionOpen) await f.db.c.query("ROLLBACK").catch(() => {});
    await f.db.c.query('ALTER TABLE "PhysicalCleanupQueue" ENABLE TRIGGER guard_admit').catch(() => {});
    await f.db.c.query('ALTER TABLE "PhysicalCleanupObjectFinishEvidence" ENABLE TRIGGER guard_admit').catch(() => {});
    await dropReporter(f, reportRole); await f.close();
  }
});

test("actual lock timeout returns fixed unavailable state without leaking database errors", async () => {
  const f = await photosFixture();
  let reportRole: Awaited<ReturnType<typeof reporter>> | undefined;
  const blocker = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL, options: `-c search_path=${f.db.schema}` });
  try {
    reportRole = await reporter(f);
    await blocker.connect();
    await blocker.query("BEGIN");
    await blocker.query('LOCK TABLE "PhysicalCleanupQueue" IN ACCESS EXCLUSIVE MODE');
    const started = performance.now();
    await expect(runObjectCleanupReport(reportRole.pool)).resolves.toEqual({ error: "REPORT_UNAVAILABLE", exitCode: 3 });
    expect(performance.now() - started).toBeGreaterThanOrEqual(900);
    expect(performance.now() - started).toBeLessThan(3000);
    await blocker.query("ROLLBACK");
    expect((await f.db.c.query('SELECT count(*)::int n FROM "PhysicalCleanupQueue"')).rows[0].n).toBe(0);
  } finally {
    await blocker.query("ROLLBACK").catch(() => {});
    await blocker.end().catch(() => {});
    await dropReporter(f, reportRole); await f.close();
  }
});

test("contiguous replay generations preserve historical outcomes and acknowledge only the matching successful generation", async () => {
  const f=await photosFixture();
  let reportRole:Awaited<ReturnType<typeof reporter>>|undefined;
  try {
    const queue=randomUUID(),runs=[randomUUID(),randomUUID(),randomUUID()];
    await f.db.c.query('ALTER TABLE "PhysicalCleanupQueue" DISABLE TRIGGER guard_admit');
    await f.db.c.query(`INSERT INTO "PhysicalCleanupQueue"(id,kind,opaque_ref,cutoff,state,next_attempt,run_id,fence,attempts)
      VALUES($1,'OBJECT',$2,clock_timestamp(),'DONE',clock_timestamp(),$3,8,5)`,[queue,randomUUID(),runs[2]]);
    await f.db.c.query('ALTER TABLE "PhysicalCleanupQueue" ENABLE TRIGGER guard_admit');
    await f.db.c.query('ALTER TABLE "PhysicalCleanupReplayAudit" DISABLE TRIGGER guard_admit');
    for(let index=0;index<3;index++) {
      const fence=index+6;
      await f.db.c.query(`INSERT INTO "PhysicalCleanupReplayAudit"(request_id,queue_id,prior_fence,replay_fence,run_id,actor,reason,replayed_at,transaction_id)
        VALUES($1,$2,$3,$4,$5,$6,'ADAPTER_RECOVERED',clock_timestamp(),pg_current_xact_id())`,[randomUUID(),queue,fence-1,fence,runs[index],f.role]);
    }
    await f.db.c.query('ALTER TABLE "PhysicalCleanupReplayAudit" ENABLE TRIGGER guard_admit');
    await f.db.c.query('ALTER TABLE "PhysicalCleanupObjectFinishEvidence" DISABLE TRIGGER guard_admit');
    await f.db.c.query(`INSERT INTO "PhysicalCleanupObjectFinishEvidence" VALUES($1,$2,8,clock_timestamp(),'RUNNER_RECEIPT_V1')`,[queue,runs[2]]);
    await f.db.c.query('ALTER TABLE "PhysicalCleanupObjectFinishEvidence" ENABLE TRIGGER guard_admit');
    reportRole=await reporter(f);
    const result=await runObjectCleanupReport(reportRole.pool);
    expect(result.exitCode).toBe(0);
    if (!("report" in result)) throw new Error("expected report");
    expect(result.report.replay.outcomes).toEqual({RUNNING_LIVE:"0",RUNNING_EXPIRED:"0",REQUARANTINED_CURRENT:"0",ACKNOWLEDGED_SUCCESS:"1",SUPERSEDED_UNOBSERVED:"2",UNKNOWN:"0"});
    expect(result.report.replay.reason_outcomes).toEqual({
      ADAPTER_RECOVERED: {RUNNING_LIVE:"0",RUNNING_EXPIRED:"0",REQUARANTINED_CURRENT:"0",ACKNOWLEDGED_SUCCESS:"1",SUPERSEDED_UNOBSERVED:"2",UNKNOWN:"0"},
      INVENTORY_RECONCILED: {RUNNING_LIVE:"0",RUNNING_EXPIRED:"0",REQUARANTINED_CURRENT:"0",ACKNOWLEDGED_SUCCESS:"0",SUPERSEDED_UNOBSERVED:"0",UNKNOWN:"0"},
      FALSE_INVARIANT_CORRECTED: {RUNNING_LIVE:"0",RUNNING_EXPIRED:"0",REQUARANTINED_CURRENT:"0",ACKNOWLEDGED_SUCCESS:"0",SUPERSEDED_UNOBSERVED:"0",UNKNOWN:"0"},
      INVALID: {RUNNING_LIVE:"0",RUNNING_EXPIRED:"0",REQUARANTINED_CURRENT:"0",ACKNOWLEDGED_SUCCESS:"0",SUPERSEDED_UNOBSERVED:"0",UNKNOWN:"0"},
    });
    expect(result.report.finish).toEqual({RUNNER_VERIFIED_ACK:"1",UNKNOWN:"0"});
    expect(result.report.alerts).toEqual([]);
  } finally {await dropReporter(f,reportRole);await f.close();}
});

test("only fully valid ordinary and replay finish evidence is acknowledged", async () => {
  const f=await photosFixture();
  let reportRole:Awaited<ReturnType<typeof reporter>>|undefined;
  try {
    const cases=["valid","null-time","null-run","null-fence","null-contract","wrong-run"] as const;
    const queues=Object.fromEntries(cases.map((name)=>[name,randomUUID()])) as Record<(typeof cases)[number],string>;
    const runs=Object.fromEntries(cases.map((name)=>[name,randomUUID()])) as Record<(typeof cases)[number],string>;
    await f.db.c.query('ALTER TABLE "PhysicalCleanupQueue" DISABLE TRIGGER guard_admit');
    await f.db.c.query('ALTER TABLE "PhysicalCleanupReplayAudit" DISABLE TRIGGER guard_admit');
    await f.db.c.query('ALTER TABLE "PhysicalCleanupObjectFinishEvidence" ALTER COLUMN run_id DROP NOT NULL, ALTER COLUMN fence DROP NOT NULL, ALTER COLUMN finished_at DROP NOT NULL, ALTER COLUMN verification_contract DROP NOT NULL');
    await f.db.c.query('ALTER TABLE "PhysicalCleanupObjectFinishEvidence" DISABLE TRIGGER guard_admit');
    for(const name of cases) {
      await f.db.c.query(`INSERT INTO "PhysicalCleanupQueue"(id,kind,opaque_ref,cutoff,state,next_attempt,run_id,fence,attempts)
        VALUES($1,'OBJECT',$2,clock_timestamp(),'DONE',clock_timestamp(),$3,6,5)`,[queues[name],randomUUID(),runs[name]]);
      await f.db.c.query(`INSERT INTO "PhysicalCleanupReplayAudit"(request_id,queue_id,prior_fence,replay_fence,run_id,actor,reason,replayed_at,transaction_id)
        VALUES($1,$2,5,6,$3,$4,'ADAPTER_RECOVERED',clock_timestamp(),pg_current_xact_id())`,[randomUUID(),queues[name],runs[name],f.role]);
      await f.db.c.query(`INSERT INTO "PhysicalCleanupObjectFinishEvidence" VALUES($1,$2,$3,$4,$5)`,[
        queues[name],name==="null-run"?null:name==="wrong-run"?randomUUID():runs[name],name==="null-fence"?null:6,
        name==="null-time"?null:new Date(),name==="null-contract"?null:"RUNNER_RECEIPT_V1",
      ]);
    }
    await f.db.c.query('ALTER TABLE "PhysicalCleanupQueue" ENABLE TRIGGER guard_admit');
    await f.db.c.query('ALTER TABLE "PhysicalCleanupReplayAudit" ENABLE TRIGGER guard_admit');
    await f.db.c.query('ALTER TABLE "PhysicalCleanupObjectFinishEvidence" ENABLE TRIGGER guard_admit');
    reportRole=await reporter(f);
    const result=await runObjectCleanupReport(reportRole.pool);
    expect(result.exitCode).toBe(2);
    if (!("report" in result)) throw new Error("expected report");
    expect(result.report.finish).toEqual({RUNNER_VERIFIED_ACK:"1",UNKNOWN:"5"});
    expect(result.report.replay.outcomes).toEqual({RUNNING_LIVE:"0",RUNNING_EXPIRED:"0",REQUARANTINED_CURRENT:"0",ACKNOWLEDGED_SUCCESS:"1",SUPERSEDED_UNOBSERVED:"0",UNKNOWN:"5"});
    expect(result.report.replay.reason_outcomes.ADAPTER_RECOVERED).toEqual({RUNNING_LIVE:"0",RUNNING_EXPIRED:"0",REQUARANTINED_CURRENT:"0",ACKNOWLEDGED_SUCCESS:"1",SUPERSEDED_UNOBSERVED:"0",UNKNOWN:"5"});
    expect(result.report.reconciliation.finish_evidence_drift_count).toBe("6");
    expect(result.report.alerts).toContain("OBJECT_FINISH_EVIDENCE_DRIFT");
  } finally {await dropReporter(f,reportRole);await f.close();}
});

test("each null mandatory queue and audit input is explicit integrity drift", async () => {
  const f=await photosFixture();
  let reportRole:Awaited<ReturnType<typeof reporter>>|undefined;
  try {
    await f.db.c.query('ALTER TABLE "PhysicalCleanupQueue" ALTER COLUMN state DROP NOT NULL, ALTER COLUMN fence DROP NOT NULL, ALTER COLUMN attempts DROP NOT NULL, ALTER COLUMN last_error DROP NOT NULL');
    await f.db.c.query('ALTER TABLE "PhysicalCleanupQueue" DISABLE TRIGGER guard_admit');
    for(const [state,fence,attempts] of [["PENDING",1,null],["PENDING",null,1],["PENDING",null,null],[null,1,1]] as const)
      await f.db.c.query(`INSERT INTO "PhysicalCleanupQueue"(id,kind,opaque_ref,cutoff,state,next_attempt,fence,attempts)
        VALUES($1,'OBJECT',$2,clock_timestamp(),$3,clock_timestamp(),$4,$5)`,[randomUUID(),randomUUID(),state,fence,attempts]);
    const auditQueues=Array.from({length:7},()=>randomUUID());
    for(let index=0;index<auditQueues.length;index++) await f.db.c.query(`INSERT INTO "PhysicalCleanupQueue"(id,kind,opaque_ref,cutoff,state,next_attempt,fence,attempts,last_error)
      VALUES($1,'OBJECT',$2,clock_timestamp()-interval '10 minutes','QUARANTINED',clock_timestamp(),6,5,$3)`,[auditQueues[index],randomUUID(),index===0?null:'UNAVAILABLE']);
    await f.db.c.query('ALTER TABLE "PhysicalCleanupQueue" ENABLE TRIGGER guard_admit');
    await f.db.c.query('ALTER TABLE "PhysicalCleanupReplayAudit" ALTER COLUMN prior_fence DROP NOT NULL, ALTER COLUMN replay_fence DROP NOT NULL, ALTER COLUMN run_id DROP NOT NULL, ALTER COLUMN actor DROP NOT NULL, ALTER COLUMN reason DROP NOT NULL, ALTER COLUMN replayed_at DROP NOT NULL, ALTER COLUMN transaction_id DROP NOT NULL');
    await f.db.c.query('ALTER TABLE "PhysicalCleanupReplayAudit" DISABLE TRIGGER guard_admit');
    const auditRows:{prior:number|null;fence:number|null;run:string|null;actor:string|null;reason:string|null;replayed:string|null;transaction:string|null}[]=[
      {prior:null,fence:6,run:randomUUID(),actor:f.role,reason:"ADAPTER_RECOVERED",replayed:"clock_timestamp()",transaction:"pg_current_xact_id()"},
      {prior:5,fence:null,run:randomUUID(),actor:f.role,reason:"ADAPTER_RECOVERED",replayed:"clock_timestamp()",transaction:"pg_current_xact_id()"},
      {prior:5,fence:6,run:null,actor:f.role,reason:"ADAPTER_RECOVERED",replayed:"clock_timestamp()",transaction:"pg_current_xact_id()"},
      {prior:5,fence:6,run:randomUUID(),actor:null,reason:"ADAPTER_RECOVERED",replayed:"clock_timestamp()",transaction:"pg_current_xact_id()"},
      {prior:5,fence:6,run:randomUUID(),actor:f.role,reason:null,replayed:"clock_timestamp()",transaction:"pg_current_xact_id()"},
      {prior:5,fence:6,run:randomUUID(),actor:f.role,reason:"ADAPTER_RECOVERED",replayed:null,transaction:"pg_current_xact_id()"},
      {prior:5,fence:6,run:randomUUID(),actor:f.role,reason:"ADAPTER_RECOVERED",replayed:"clock_timestamp()",transaction:null},
    ];
    for(let index=0;index<auditRows.length;index++) {
      const {prior,fence,run,actor,reason,replayed,transaction}=auditRows[index]!;
      await f.db.c.query(`INSERT INTO "PhysicalCleanupReplayAudit"(request_id,queue_id,prior_fence,replay_fence,run_id,actor,reason,replayed_at,transaction_id)
        VALUES($1,$2,$3,$4,$5,$6,$7,${replayed??"NULL"},${transaction??"NULL"})`,[randomUUID(),auditQueues[index],prior,fence,run,actor,reason]);
    }
    await f.db.c.query('ALTER TABLE "PhysicalCleanupReplayAudit" ENABLE TRIGGER guard_admit');
    reportRole=await reporter(f);
    const result=await runObjectCleanupReport(reportRole.pool);
    expect(result.exitCode).toBe(2);
    if (!("report" in result)) throw new Error("expected report");
    expect(result.report.reconciliation.queue_counter_state_drift_count).toBe("4");
    expect(result.report.reconciliation.audit_drift_count).toBe("7");
    expect(result.report.queue.states).toEqual({PENDING:"3",RUNNING:"0",DONE:"0",QUARANTINED:"7",INVALID:"1"});
    expect(result.report.queue.quarantined_by_error).toEqual({TRANSIENT:"0",UNAVAILABLE:"6",INVARIANT_FAILURE:"0",INVALID:"1"});
    expect(Number(result.report.queue.oldest_intent_age_seconds.INVALID)).toBeGreaterThanOrEqual(600);
    expect(result.report.alerts).toEqual(expect.arrayContaining(["QUEUE_COUNTER_STATE_DRIFT","REPLAY_AUDIT_DRIFT"]));
  } finally {await dropReporter(f,reportRole);await f.close();}
});

test.each([
  ["actor", "2"],
  ["transaction_id", "2"],
  ["prior_fence", "2"],
  ["reason", "2"],
  ["request_id", "4"],
] as const)("a null replay audit %s is UNKNOWN while independent finish evidence stays acknowledged", async (column, auditDrift) => {
  const f=await photosFixture();
  let reportRole:Awaited<ReturnType<typeof reporter>>|undefined;
  try {
    const queue=randomUUID(),run=randomUUID();
    await f.db.c.query('ALTER TABLE "PhysicalCleanupQueue" DISABLE TRIGGER guard_admit');
    await f.db.c.query(`INSERT INTO "PhysicalCleanupQueue"(id,kind,opaque_ref,cutoff,state,next_attempt,run_id,fence,attempts)
      VALUES($1,'OBJECT',$2,clock_timestamp(),'DONE',clock_timestamp(),$3,6,5)`,[queue,randomUUID(),run]);
    await f.db.c.query('ALTER TABLE "PhysicalCleanupQueue" ENABLE TRIGGER guard_admit');
    if(column==="request_id") await f.db.c.query('ALTER TABLE "PhysicalCleanupReplayAudit" DROP CONSTRAINT "PhysicalCleanupReplayAudit_pkey"');
    await f.db.c.query(`ALTER TABLE "PhysicalCleanupReplayAudit" ALTER COLUMN "${column}" DROP NOT NULL`);
    await f.db.c.query('ALTER TABLE "PhysicalCleanupReplayAudit" DISABLE TRIGGER guard_admit');
    await f.db.c.query(`INSERT INTO "PhysicalCleanupReplayAudit"(request_id,queue_id,prior_fence,replay_fence,run_id,actor,reason,replayed_at,transaction_id)
      VALUES($1,$2,$3,6,$4,$5,$6,clock_timestamp(),${column==="transaction_id"?"NULL":"pg_current_xact_id()"})`,[
      column==="request_id"?null:randomUUID(),queue,column==="prior_fence"?null:5,run,column==="actor"?null:f.role,column==="reason"?null:"ADAPTER_RECOVERED",
    ]);
    await f.db.c.query('ALTER TABLE "PhysicalCleanupReplayAudit" ENABLE TRIGGER guard_admit');
    await f.db.c.query('ALTER TABLE "PhysicalCleanupObjectFinishEvidence" DISABLE TRIGGER guard_admit');
    await f.db.c.query(`INSERT INTO "PhysicalCleanupObjectFinishEvidence" VALUES($1,$2,6,clock_timestamp(),'RUNNER_RECEIPT_V1')`,[queue,run]);
    await f.db.c.query('ALTER TABLE "PhysicalCleanupObjectFinishEvidence" ENABLE TRIGGER guard_admit');
    reportRole=await reporter(f);
    const result=await runObjectCleanupReport(reportRole.pool);
    expect(result.exitCode).toBe(2);
    if (!("report" in result)) throw new Error("expected report");
    expect(result.report.finish).toEqual({RUNNER_VERIFIED_ACK:"1",UNKNOWN:"0"});
    expect(result.report.replay.outcomes).toEqual({RUNNING_LIVE:"0",RUNNING_EXPIRED:"0",REQUARANTINED_CURRENT:"0",ACKNOWLEDGED_SUCCESS:"0",SUPERSEDED_UNOBSERVED:"0",UNKNOWN:"1"});
    const reasonKey=column==="reason"?"INVALID":"ADAPTER_RECOVERED";
    expect(result.report.replay.reasons[reasonKey]).toBe("1");
    expect(result.report.replay.reason_outcomes[reasonKey]).toEqual({RUNNING_LIVE:"0",RUNNING_EXPIRED:"0",REQUARANTINED_CURRENT:"0",ACKNOWLEDGED_SUCCESS:"0",SUPERSEDED_UNOBSERVED:"0",UNKNOWN:"1"});
    expect(result.report.reconciliation).toMatchObject({missing_generation_count:"1",missing_generation_queue_count:"1",audit_drift_count:auditDrift});
    expect(result.report.alerts).toEqual(["REPLAY_AUDIT_DRIFT","REPLAY_GENERATION_MISSING"]);
    expect(JSON.stringify(result.report)).not.toContain(f.role);
  } finally {await dropReporter(f,reportRole);await f.close();}
});

test("malformed replay audits cannot enter any state-specific outcome branch", async () => {
  const f=await photosFixture();
  let reportRole:Awaited<ReturnType<typeof reporter>>|undefined;
  try {
    const states=["live","expired","quarantined","superseded","success"] as const;
    const queues=Object.fromEntries(states.map((state)=>[state,randomUUID()])) as Record<(typeof states)[number],string>;
    const runs=Object.fromEntries(states.map((state)=>[state,randomUUID()])) as Record<(typeof states)[number],string>;
    await f.db.c.query('ALTER TABLE "PhysicalCleanupQueue" DISABLE TRIGGER guard_admit');
    const insertQueue=(name:(typeof states)[number],state:string,fence:number,run:string|null,lease:string|null,lastError:string|null)=>f.db.c.query(`
      INSERT INTO "PhysicalCleanupQueue"(id,kind,opaque_ref,cutoff,state,next_attempt,run_id,lease_until,fence,attempts,last_error)
      VALUES($1,'OBJECT',$2,clock_timestamp(),$3,clock_timestamp(),$4,$5,$6,5,$7)`,[queues[name],randomUUID(),state,run,lease,fence,lastError]);
    await insertQueue("live","RUNNING",6,runs.live,"infinity",null);
    await insertQueue("expired","RUNNING",6,runs.expired,"2020-01-01",null);
    await insertQueue("quarantined","QUARANTINED",6,null,null,"UNAVAILABLE");
    await insertQueue("superseded","RUNNING",7,runs.superseded,"infinity",null);
    await insertQueue("success","DONE",6,runs.success,null,null);
    await f.db.c.query('ALTER TABLE "PhysicalCleanupQueue" ENABLE TRIGGER guard_admit');
    await f.db.c.query('ALTER TABLE "PhysicalCleanupReplayAudit" ALTER COLUMN actor DROP NOT NULL');
    await f.db.c.query('ALTER TABLE "PhysicalCleanupReplayAudit" DISABLE TRIGGER guard_admit');
    for(const name of states) await f.db.c.query(`INSERT INTO "PhysicalCleanupReplayAudit"
      (request_id,queue_id,prior_fence,replay_fence,run_id,actor,reason,replayed_at,transaction_id)
      VALUES($1,$2,5,6,$3,NULL,'ADAPTER_RECOVERED',clock_timestamp(),pg_current_xact_id())`,[randomUUID(),queues[name],runs[name]]);
    await f.db.c.query(`INSERT INTO "PhysicalCleanupReplayAudit"
      (request_id,queue_id,prior_fence,replay_fence,run_id,actor,reason,replayed_at,transaction_id)
      VALUES($1,$2,6,7,$3,$4,'ADAPTER_RECOVERED',clock_timestamp(),pg_current_xact_id())`,[randomUUID(),queues.superseded,runs.superseded,f.role]);
    await f.db.c.query('ALTER TABLE "PhysicalCleanupReplayAudit" ENABLE TRIGGER guard_admit');
    await f.db.c.query('ALTER TABLE "PhysicalCleanupObjectFinishEvidence" DISABLE TRIGGER guard_admit');
    await f.db.c.query(`INSERT INTO "PhysicalCleanupObjectFinishEvidence" VALUES($1,$2,6,clock_timestamp(),'RUNNER_RECEIPT_V1')`,[queues.success,runs.success]);
    await f.db.c.query('ALTER TABLE "PhysicalCleanupObjectFinishEvidence" ENABLE TRIGGER guard_admit');
    reportRole=await reporter(f);
    const result=await runObjectCleanupReport(reportRole.pool);
    expect(result.exitCode).toBe(2);
    if (!("report" in result)) throw new Error("expected report");
    expect(result.report.finish).toEqual({RUNNER_VERIFIED_ACK:"1",UNKNOWN:"0"});
    expect(result.report.replay.reasons).toEqual({ADAPTER_RECOVERED:"6",INVENTORY_RECONCILED:"0",FALSE_INVARIANT_CORRECTED:"0",INVALID:"0"});
    expect(result.report.replay.outcomes).toEqual({RUNNING_LIVE:"1",RUNNING_EXPIRED:"0",REQUARANTINED_CURRENT:"0",ACKNOWLEDGED_SUCCESS:"0",SUPERSEDED_UNOBSERVED:"0",UNKNOWN:"5"});
    expect(result.report.replay.reason_outcomes.ADAPTER_RECOVERED).toEqual({RUNNING_LIVE:"1",RUNNING_EXPIRED:"0",REQUARANTINED_CURRENT:"0",ACKNOWLEDGED_SUCCESS:"0",SUPERSEDED_UNOBSERVED:"0",UNKNOWN:"5"});
    expect(Object.values(result.report.replay.outcomes).reduce((total,value)=>total+Number(value),0)).toBe(6);
    expect(result.report.alerts).toEqual(expect.arrayContaining(["OBJECT_QUARANTINED","REPLAY_AUDIT_DRIFT","REPLAY_GENERATION_MISSING"]));
  } finally {await dropReporter(f,reportRole);await f.close();}
});

test("an inheriting login cannot borrow a registered parent report identity", async () => {
  const f=await photosFixture();
  const parent=`report_parent_${randomUUID().replaceAll("-","")}`;
  const child=`report_child_${randomUUID().replaceAll("-","")}`;
  const password=randomBytes(24).toString("hex");
  let pool:pg.Pool|undefined;
  try {
    await f.db.c.query(`CREATE ROLE "${parent}" NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`);
    await f.db.c.query(`CREATE ROLE "${child}" LOGIN PASSWORD '${password}' INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`);
    await f.db.c.query(`GRANT "${parent}" TO "${child}"`);
    await f.db.c.query(`INSERT INTO "${f.db.schema}_guard".command VALUES($1,'PhysicalCleanupReport.v1','SUBJECT_EFFECT',1)`,[parent]);
    await f.db.c.query(`GRANT USAGE ON SCHEMA "${f.db.schema}" TO "${parent}"`);
    await f.db.c.query(`GRANT EXECUTE ON FUNCTION retention_report_object_cleanup_v1() TO "${parent}"`);
    const url=new URL(process.env.TEST_DATABASE_URL!);url.username=child;url.password=password;url.searchParams.set("options",`-c search_path=${f.db.schema}`);
    pool=new pg.Pool({connectionString:url.toString()});
    expect((await f.db.c.query(`SELECT pg_has_role($1,$2,'USAGE') inherited,has_function_privilege($1,$3,'EXECUTE') execute`,
      [child,parent,`${f.db.schema}.retention_report_object_cleanup_v1()`])).rows[0]).toEqual({inherited:true,execute:true});
    await expect(runObjectCleanupReport(pool)).resolves.toEqual({error:"REPORT_UNAVAILABLE",exitCode:3});
  } finally {
    await pool?.end().catch(()=>{});
    await f.db.c.query(`DROP OWNED BY "${child}"`).catch(()=>{});await f.db.c.query(`DROP ROLE IF EXISTS "${child}"`).catch(()=>{});
    await f.db.c.query(`DROP OWNED BY "${parent}"`).catch(()=>{});await f.db.c.query(`DROP ROLE IF EXISTS "${parent}"`).catch(()=>{});
    await f.close();
  }
});

test("a lease exactly equal to the report statement snapshot is immediately expired", async () => {
  const f=await photosFixture();
  let reportRole:Awaited<ReturnType<typeof reporter>>|undefined;
  try {
    const queue=randomUUID(),run=randomUUID();
    await f.db.c.query('ALTER TABLE "PhysicalCleanupQueue" DISABLE TRIGGER guard_admit');
    await f.db.c.query(`INSERT INTO "PhysicalCleanupQueue"(id,kind,opaque_ref,cutoff,state,next_attempt,run_id,lease_until,fence,attempts)
      VALUES($1,'OBJECT',$2,clock_timestamp(),'RUNNING',clock_timestamp(),$3,'infinity',6,5)`,[queue,randomUUID(),run]);
    await f.db.c.query('ALTER TABLE "PhysicalCleanupQueue" ENABLE TRIGGER guard_admit');
    await f.db.c.query('ALTER TABLE "PhysicalCleanupReplayAudit" DISABLE TRIGGER guard_admit');
    await f.db.c.query(`INSERT INTO "PhysicalCleanupReplayAudit"(request_id,queue_id,prior_fence,replay_fence,run_id,actor,reason,replayed_at,transaction_id)
      VALUES($1,$2,5,6,$3,$4,'ADAPTER_RECOVERED',clock_timestamp()-interval '1 second',pg_current_xact_id())`,[randomUUID(),queue,run,f.role]);
    await f.db.c.query('ALTER TABLE "PhysicalCleanupReplayAudit" ENABLE TRIGGER guard_admit');
    reportRole=await reporter(f);
    // Migrator-only deterministic boundary: the simple-query message gives the
    // UPDATE and report call one statement_timestamp, then executes the report
    // in its required read-only transaction. Runtime reporter grants remain
    // covered separately and never include this temporary column privilege.
    await f.db.c.query('ALTER TABLE "PhysicalCleanupQueue" DISABLE TRIGGER guard_admit');
    await f.db.c.query(`GRANT SELECT(id),UPDATE(lease_until) ON "PhysicalCleanupQueue" TO "${reportRole.role}"`);
    const responses=await reportRole.pool.query(`BEGIN; UPDATE "PhysicalCleanupQueue" SET lease_until=statement_timestamp() WHERE id='${queue}'; COMMIT;
      BEGIN READ ONLY ISOLATION LEVEL READ COMMITTED; SELECT retention_report_object_cleanup_v1() report; COMMIT`);
    const selected=(responses as unknown as {rows:{report:unknown}[]}[]).find((response)=>response.rows?.[0]?.report);
    expect(selected?.rows[0]?.report).toMatchObject({replay:{live_count:"0",expired_count:"1",oldest_overdue_seconds:"0"},alerts:expect.arrayContaining(["REPLAY_LEASE_EXPIRED"])});
  } finally {
    await f.db.c.query('ALTER TABLE "PhysicalCleanupQueue" ENABLE TRIGGER guard_admit').catch(()=>{});
    await dropReporter(f,reportRole);await f.close();
  }
});
