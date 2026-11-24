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
    const before = (await f.db.c.query(`SELECT count(*)::int q,(SELECT count(*)::int FROM "PhysicalCleanupReplayAudit") a,(SELECT count(*)::int FROM "PhysicalCleanupObjectFinishEvidence") e FROM "PhysicalCleanupQueue"`)).rows[0];

    const result = await runObjectCleanupReport(reportRole.pool);
    expect(result.exitCode).toBe(0);
    if (!("report" in result)) throw new Error("expected report");
    expect(result.report).toMatchObject({ contract: "OBJECT_CLEANUP_REPORT_V1", report_status: "COMPLETE", storage_completeness: "UNKNOWN_EXTERNAL", alerts: [] });
    expect(result.report?.queue.states).toEqual({ PENDING: "0", RUNNING: "0", DONE: "0", QUARANTINED: "0", INVALID: "0" });
    expect((await f.db.c.query(`SELECT count(*)::int q,(SELECT count(*)::int FROM "PhysicalCleanupReplayAudit") a,(SELECT count(*)::int FROM "PhysicalCleanupObjectFinishEvidence") e FROM "PhysicalCleanupQueue"`)).rows[0]).toEqual(before);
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
    expect((await f.db.c.query('SELECT rolcanlogin,rolsuper,rolcreatedb,rolcreaterole,rolreplication,rolbypassrls FROM pg_roles WHERE rolname=$1',[reportRole.role])).rows[0])
      .toEqual({ rolcanlogin: true, rolsuper: false, rolcreatedb: false, rolcreaterole: false, rolreplication: false, rolbypassrls: false });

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
    expect(result.report.finish).toEqual({RUNNER_VERIFIED_ACK:"1",UNKNOWN:"0"});
    expect(result.report.alerts).toEqual([]);
  } finally {await dropReporter(f,reportRole);await f.close();}
});
