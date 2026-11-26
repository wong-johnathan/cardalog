import { randomUUID } from "node:crypto";
import pg from "pg";
import { expect, test, vi } from "vitest";
import { PgRetentionRepository } from "../../../src/server/lifecycle/projection";
import { runPhysicalCleanupBatch, type PhysicalCleanupBackend } from "../../../src/worker/deletion/purge";
import type { PendingUploadCleanupBackend } from "../../../src/worker/deletion/pending-cleanup";
import { presignConditionalCopy } from "../../../src/server/photos/s3";
import { jpeg, photosFixture } from "./fixture";
import { commitAckProxy } from "../transactions/commit-proxy";

vi.mock("server-only", () => ({}));

test("marked pending upload dispatches v2 closure, per-delete reauthorization, complete absence and pending finish", async () => {
  const queueId = randomUUID();
  const photoId = randomUUID();
  const receiptId = randomUUID();
  const f = await photosFixture({ seed: async (client) => {
    // Explicit non-elapsed synthetic fixture: the genuine 600-second wall-clock
    // proof is separate; this case isolates worker dispatch and SQL finish.
    await client.query(`INSERT INTO "PhysicalCleanupQueue"(id,kind,opaque_ref,cutoff,state,next_attempt,fence,attempts)
      VALUES($1,'OBJECT',$2,clock_timestamp()-interval '1 hour','PENDING',clock_timestamp()-interval '1 second',0,0)`, [queueId, photoId]);
    await client.query(`INSERT INTO "PhysicalCleanupPendingUploadBarrier"(queue_id,receipt_id,not_before,verification_contract)
      VALUES($1,$2,clock_timestamp()-interval '1 second','PENDING_UPLOAD_WRITERS_CLOSED_V1')`, [queueId, receiptId]);
  } });
  try {
    await f.db.c.query(`INSERT INTO "${f.db.schema}_guard".command VALUES($1,'RetentionSweep.v1','SUBJECT_EFFECT',1)`, [f.role]);
    await f.db.c.query(`GRANT EXECUTE ON FUNCTION retention_claim_cleanup_v1(integer),retention_finish_cleanup_v1(uuid,uuid,bigint,boolean,text) TO "${f.role}"`);
    const repository = new PgRetentionRepository(f.pool);
    const operations: string[] = [];
    const backend: PhysicalCleanupBackend & PendingUploadCleanupBackend = {
      evidence: "NON_SECURITY_TEST_DOUBLE",
      readiness: async () => true,
      remove: async () => { throw new Error("LEGACY_REMOVE_MUST_NOT_RUN"); },
      verify: async () => false,
      closeWriters: async (job, nonce) => {
        operations.push("writers-closed");
        return { id: job.id, opaque_ref: job.opaque_ref, generation: "synthetic-map-v1", nonce,
          closed_at: new Date().toISOString(), contract: "WRITERS_CLOSED", proof: "SYNTHETIC_DRAIN_BARRIER" };
      },
      verifyWritersClosed: async () => true,
      removePending: async (job, nonce, closure, reauthorize) => {
        await reauthorize(); operations.push("delete-authorized", "all-versions-absent");
        return { id: job.id, kind: job.kind, opaque_ref: job.opaque_ref, generation: closure.generation, nonce,
          deleted: true, observed_at: new Date().toISOString(), contract: "COMPLETE_ABSENCE", proof: "SYNTHETIC_COMPLETE_INVENTORY" };
      },
      verifyCompleteAbsence: async () => true,
    };

    expect(await runPhysicalCleanupBatch(repository, backend, 1, { allowNonSecurity: true, now: () => new Date().toISOString() }))
      .toMatchObject({ claimed: 1, completed: 1, failed: 0, evidence: "NON_SECURITY_TEST_DOUBLE" });
    expect(operations).toEqual(["writers-closed", "delete-authorized", "all-versions-absent"]);
    expect((await f.db.c.query(`SELECT q.state,q.attempts,q.fence::text,count(e.queue_id)::int evidence
      FROM "PhysicalCleanupQueue" q LEFT JOIN "PhysicalCleanupObjectFinishEvidence" e ON e.queue_id=q.id
      WHERE q.id=$1 GROUP BY q.id`, [queueId])).rows)
      .toEqual([{ state: "DONE", attempts: 1, fence: "1", evidence: 1 }]);
    expect((await f.db.c.query(`SELECT verification_contract FROM "PhysicalCleanupObjectFinishEvidence" WHERE queue_id=$1`, [queueId])).rows)
      .toEqual([{ verification_contract: "RUNNER_RECEIPT_V1" }]);
  } finally { await f.close(); }
}, 30_000);

test("a remotely admitted held COPY survives the losing SQL transaction and blocks synthetic writer closure", async () => {
  const f = await photosFixture();
  try {
    const bytes = jpeg(12);
    const pending = await f.service.presign({ listing_id: f.ids.listing, content_type: "image/jpeg", size_bytes: bytes.byteLength, idempotency_key: randomUUID() });
    const uploaded = await fetch(pending.upload_url, { method: "PUT", headers: { "content-type": "image/jpeg" }, body: Buffer.from(bytes) });
    expect(uploaded.status).toBe(200);
    const sourceKey = f.store.keys()[0]!;
    const finalKey = `final/held-copy-${randomUUID()}`;
    const copy = presignConditionalCopy(f.s3, sourceKey, finalKey, uploaded.headers.get("etag")!);
    f.store.operationLedger.holdNext("COPY");
    const response = fetch(copy.url, { method: "PUT", headers: copy.headers });
    await f.store.operationLedger.waitForAdmission("COPY");

    const loser = await f.pool.connect();
    await loser.query("BEGIN");
    await loser.query("SELECT 1");
    await loser.query("ROLLBACK");
    loser.release();
    expect(f.store.operationLedger.active()).toEqual([{ kind: "COPY", key: finalKey }]);
    expect(f.store.bytes(finalKey)).toBeUndefined();

    f.store.operationLedger.releaseAll();
    expect((await response).status).toBe(200);
    expect(f.store.bytes(finalKey)).toEqual(Buffer.from(bytes));
  } finally { await f.close(); }
}, 30_000);

test("simulated post-finish runner response loss leaves DONE with one immutable finish event", async () => {
  const queueId = randomUUID();
  const photoId = randomUUID();
  const f = await photosFixture({ seed: async (client) => {
    await client.query(`INSERT INTO "PhysicalCleanupQueue"(id,kind,opaque_ref,cutoff,state,next_attempt,fence,attempts)
      VALUES($1,'OBJECT',$2,clock_timestamp()-interval '1 hour','PENDING',clock_timestamp()-interval '1 second',0,0)`, [queueId, photoId]);
    await client.query(`INSERT INTO "PhysicalCleanupPendingUploadBarrier"(queue_id,receipt_id,not_before,verification_contract)
      VALUES($1,$2,clock_timestamp()-interval '1 second','PENDING_UPLOAD_WRITERS_CLOSED_V1')`, [queueId, randomUUID()]);
  } });
  try {
    await f.db.c.query(`INSERT INTO "${f.db.schema}_guard".command VALUES($1,'RetentionSweep.v1','SUBJECT_EFFECT',1)`, [f.role]);
    await f.db.c.query(`GRANT EXECUTE ON FUNCTION retention_claim_cleanup_v1(integer),retention_finish_cleanup_v1(uuid,uuid,bigint,boolean,text) TO "${f.role}"`);
    const repository = new PgRetentionRepository(f.pool);
    const ackLossRepository = {
      claimCleanup: repository.claimCleanup.bind(repository),
      authorizeObjectCleanupV2: repository.authorizeObjectCleanupV2.bind(repository),
      finishCleanup: repository.finishCleanup.bind(repository),
      finishPendingUploadCleanup: async (...args: Parameters<PgRetentionRepository["finishPendingUploadCleanup"]>) => {
        await repository.finishPendingUploadCleanup(...args);
        throw new Error("INJECTED_PENDING_FINISH_ACK_LOSS");
      },
    };
    const backend: PhysicalCleanupBackend & PendingUploadCleanupBackend = {
      evidence: "NON_SECURITY_TEST_DOUBLE", readiness: async () => true,
      remove: async () => { throw new Error("LEGACY_REMOVE_MUST_NOT_RUN"); }, verify: async () => false,
      closeWriters: async (job, nonce) => ({ id: job.id, opaque_ref: job.opaque_ref, generation: "synthetic-map-v1", nonce,
        closed_at: new Date().toISOString(), contract: "WRITERS_CLOSED", proof: "SYNTHETIC_CLOSED" }),
      verifyWritersClosed: async () => true,
      removePending: async (job, nonce, closure, reauthorize) => { await reauthorize(); return { id: job.id, kind: job.kind,
        opaque_ref: job.opaque_ref, generation: closure.generation, nonce, deleted: true, observed_at: new Date().toISOString(),
        contract: "COMPLETE_ABSENCE", proof: "SYNTHETIC_ABSENCE" }; },
      verifyCompleteAbsence: async () => true,
    };
    await expect(runPhysicalCleanupBatch(ackLossRepository, backend, 1, { allowNonSecurity: true, now: () => new Date().toISOString() })).rejects.toThrow();
    expect((await f.db.c.query(`SELECT q.state,count(e.queue_id)::int evidence FROM "PhysicalCleanupQueue" q
      LEFT JOIN "PhysicalCleanupObjectFinishEvidence" e ON e.queue_id=q.id WHERE q.id=$1 GROUP BY q.id`, [queueId])).rows)
      .toEqual([{ state: "DONE", evidence: 1 }]);
    expect(await repository.claimCleanup(1)).toEqual([]);
  } finally { await f.close(); }
}, 30_000);

test("actual pending-finish COMMIT acknowledgement loss leaves DONE with one immutable finish event", async () => {
  const queueId = randomUUID();
  const photoId = randomUUID();
  const f = await photosFixture({ seed: async (client) => {
    await client.query(`INSERT INTO "PhysicalCleanupQueue"(id,kind,opaque_ref,cutoff,state,next_attempt,fence,attempts)
      VALUES($1,'OBJECT',$2,clock_timestamp()-interval '1 hour','PENDING',clock_timestamp()-interval '1 second',0,0)`, [queueId, photoId]);
    await client.query(`INSERT INTO "PhysicalCleanupPendingUploadBarrier"(queue_id,receipt_id,not_before,verification_contract)
      VALUES($1,$2,clock_timestamp()-interval '1 second','PENDING_UPLOAD_WRITERS_CLOSED_V1')`, [queueId, randomUUID()]);
  } });
  let proxy: Awaited<ReturnType<typeof commitAckProxy>> | undefined;
  let proxied: pg.Pool | undefined;
  try {
    await f.db.c.query(`INSERT INTO "${f.db.schema}_guard".command VALUES($1,'RetentionSweep.v1','SUBJECT_EFFECT',1)`, [f.role]);
    await f.db.c.query(`GRANT EXECUTE ON FUNCTION retention_claim_cleanup_v1(integer),retention_finish_cleanup_v1(uuid,uuid,bigint,boolean,text) TO "${f.role}"`);
    proxy = await commitAckProxy(f.runtimeConnectionString);
    proxied = new pg.Pool({ connectionString: proxy.url, max: 1 });
    proxied.on("error",()=>{});
    const repository = new PgRetentionRepository(f.pool);
    let finishStage="NOT_STARTED",finishError="";
    const actualAckLossRepository = {
      claimCleanup: repository.claimCleanup.bind(repository),
      authorizeObjectCleanupV2: repository.authorizeObjectCleanupV2.bind(repository),
      finishCleanup: repository.finishCleanup.bind(repository),
      finishPendingUploadCleanup: async (job: { id:string;run_id:string;fence:string }) => {
        const client=await proxied!.connect();
        client.on("error",()=>{});
        try {
          finishStage="BEGIN";await client.query("BEGIN");
          await client.query(`SET LOCAL search_path TO "${f.db.schema}"`);
          finishStage="FINISH";
          await client.query('SELECT retention_finish_pending_upload_cleanup_verified_v1($1::uuid,$2::uuid,$3::bigint)',[job.id,job.run_id,job.fence]);
          finishStage="COMMIT";proxy!.arm();
          await client.query("COMMIT");
        } catch(error) {
          finishError=error instanceof Error?error.message:String(error);throw error;
        } finally { client.release(true); }
      },
    };
    const backend: PhysicalCleanupBackend & PendingUploadCleanupBackend = {
      evidence: "NON_SECURITY_TEST_DOUBLE", readiness: async () => true,
      remove: async () => { throw new Error("LEGACY_REMOVE_MUST_NOT_RUN"); }, verify: async () => false,
      closeWriters: async (job, nonce) => ({ id: job.id, opaque_ref: job.opaque_ref, generation: "synthetic-map-v1", nonce,
        closed_at: new Date().toISOString(), contract: "WRITERS_CLOSED", proof: "SYNTHETIC_CLOSED" }),
      verifyWritersClosed: async () => true,
      removePending: async (job, nonce, closure, reauthorize) => { await reauthorize(); return { id: job.id, kind: job.kind,
        opaque_ref: job.opaque_ref, generation: closure.generation, nonce, deleted: true, observed_at: new Date().toISOString(),
        contract: "COMPLETE_ABSENCE", proof: "SYNTHETIC_ABSENCE" }; },
      verifyCompleteAbsence: async () => true,
    };
    await expect(runPhysicalCleanupBatch(actualAckLossRepository, backend, 1, { allowNonSecurity: true, now: () => new Date().toISOString() })).rejects.toThrow("STALE_CLEANUP_FENCE");
    expect({finishStage,finishError}).toEqual({finishStage:"COMMIT",finishError:expect.any(String)});
    expect(proxy.dropped()).toBe(1);
    expect((await f.db.c.query(`SELECT q.state,count(e.queue_id)::int evidence FROM "PhysicalCleanupQueue" q
      LEFT JOIN "PhysicalCleanupObjectFinishEvidence" e ON e.queue_id=q.id WHERE q.id=$1 GROUP BY q.id`, [queueId])).rows)
      .toEqual([{ state: "DONE", evidence: 1 }]);
    expect(await repository.claimCleanup(1)).toEqual([]);
  } finally { await proxied?.end(); await proxy?.close(); await f.close(); }
}, 30_000);
