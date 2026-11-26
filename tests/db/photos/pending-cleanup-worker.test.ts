import { randomUUID } from "node:crypto";
import { createServer, request } from "node:http";
import { AddressInfo } from "node:net";
import pg from "pg";
import { expect, test, vi } from "vitest";
import { PgRetentionRepository } from "../../../src/server/lifecycle/projection";
import { payloadHash } from "../../../src/server/transactions/kernel";
import { PhotosService } from "../../../src/server/photos/service";
import { runPhysicalCleanupBatch, type PhysicalCleanupBackend } from "../../../src/worker/deletion/purge";
import type { PendingUploadCleanupBackend } from "../../../src/worker/deletion/pending-cleanup";
import { presignConditionalCopy } from "../../../src/server/photos/s3";
import { jpeg, photosFixture } from "./fixture";
import { commitAckProxy } from "../transactions/commit-proxy";

vi.mock("server-only", () => ({}));

test("controlled storage closes exact mapped generation, authenticates evidence, and denies future admission", async () => {
  const f = await photosFixture();
  try {
    const bytes = jpeg(8);
    const target = await f.service.presign({ listing_id: f.ids.listing, content_type: "image/jpeg", size_bytes: bytes.byteLength, idempotency_key: randomUUID() });
    const unrelated = await f.service.presign({ listing_id: f.ids.listing, content_type: "image/jpeg", size_bytes: bytes.byteLength, idempotency_key: randomUUID() });
    expect((await fetch(target.upload_url, { method: "PUT", headers: { "content-type": "image/jpeg" }, body: Buffer.from(bytes) })).status).toBe(200);
    expect((await fetch(unrelated.upload_url, { method: "PUT", headers: { "content-type": "image/jpeg" }, body: Buffer.from(bytes) })).status).toBe(200);
    const [targetKey, unrelatedKey] = f.store.keys();
    expect(targetKey).toBeTruthy();expect(unrelatedKey).toBeTruthy();
    const generation = "synthetic-map-v1", closureNonce = randomUUID();
    f.store.operationLedger.mapGeneration(target.photo_id, generation, [targetKey!]);
    const closure = f.store.operationLedger.closeGeneration(target.photo_id, generation, closureNonce);
    expect(f.store.operationLedger.verifyClosure(target.photo_id, generation, closureNonce, closure.closed_at, closure.proof)).toBe(true);
    expect(f.store.operationLedger.verifyClosure(target.photo_id, generation, randomUUID(), closure.closed_at, closure.proof)).toBe(false);
    expect(f.store.operationLedger.verifyClosure(unrelated.photo_id, generation, closureNonce, closure.closed_at, closure.proof)).toBe(false);
    expect(f.store.operationLedger.verifyClosure(target.photo_id, generation, closureNonce, closure.closed_at, `${closure.proof}00`)).toBe(false);
    expect((await fetch(target.upload_url, { method: "PUT", headers: { "content-type": "image/jpeg" }, body: Buffer.from(bytes) })).status).toBe(409);
    expect((await fetch(`${f.store.endpoint}/${f.s3.bucket}/${targetKey}`, { method: "DELETE" })).status).toBe(204);
    const absenceNonce = randomUUID();
    const absence = f.store.operationLedger.completeAbsence(target.photo_id, generation, absenceNonce, closure.closed_at);
    expect(f.store.operationLedger.verifyAbsence(target.photo_id, generation, absenceNonce, closure.closed_at, absence.observed_at, absence.proof)).toBe(true);
    expect(f.store.operationLedger.verifyAbsence(target.photo_id, generation, randomUUID(), closure.closed_at, absence.observed_at, absence.proof)).toBe(false);
    expect(f.store.operationLedger.verifyAbsence(target.photo_id, generation, absenceNonce, closure.closed_at, absence.observed_at, `${absence.proof}00`)).toBe(false);
    expect(f.store.bytes(unrelatedKey!)).toEqual(Buffer.from(bytes));
    expect(f.store.operationLedger.admissions()).toEqual(expect.arrayContaining([
      { kind: "PUT", key: targetKey, state: "COMPLETED" },
      { kind: "PUT", key: unrelatedKey, state: "COMPLETED" },
    ]));
  } finally { await f.close(); }
}, 30_000);

test("loopback HTTP response loss after real abandonment commit recovers the same receipt and queue", async () => {
  const f = await photosFixture();
  const pending = await f.service.presign({ listing_id: f.ids.listing, content_type: "image/jpeg", size_bytes: jpeg(8).byteLength, idempotency_key: randomUUID() });
  const key = randomUUID();
  const server = createServer(async (_req, res) => {
    await f.service.abandon({ listing_id: f.ids.listing, photo_id: pending.photo_id, expected_version: 0,
      confirmation: "ABANDON_UNFINISHED_UPLOAD", idempotency_key: key });
    res.socket?.destroy();
  });
  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    await expect(new Promise<void>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, path: "/abandon", method: "POST" }, (response) => {
        response.resume();response.on("end", resolve);
      });
      req.on("error", reject);req.end();
    })).rejects.toThrow();
    const recovered = await f.service.abandon({ listing_id: f.ids.listing, photo_id: pending.photo_id, expected_version: 0,
      confirmation: "ABANDON_UNFINISHED_UPLOAD", idempotency_key: key });
    expect(recovered).toMatchObject({ abandoned_photo_id: pending.photo_id, accepted: { command: "ListingPhotoAbandon.v1", result_version: 1 } });
    expect((await f.db.c.query(`SELECT
      (SELECT count(*)::int FROM "MutationReceipt" WHERE command='ListingPhotoAbandon.v1' AND client_key=$1) receipts,
      (SELECT count(*)::int FROM "PhysicalCleanupQueue" WHERE opaque_ref=$2) queues,
      (SELECT count(*)::int FROM "PhysicalCleanupPendingUploadBarrier" b JOIN "PhysicalCleanupQueue" q ON q.id=b.queue_id WHERE q.opaque_ref=$2) barriers`, [key, pending.photo_id])).rows[0])
      .toEqual({ receipts: 1, queues: 1, barriers: 1 });
  } finally { await new Promise<void>((resolve) => server.close(() => resolve())); await f.close(); }
}, 30_000);

test("actual abandonment COMMIT acknowledgement loss recovers the original target without duplicate effects", async () => {
  const freshSession=randomUUID();
  const f = await photosFixture({seed:async(client,ids,{sellerSession})=>{
    await client.query(`UPDATE "Session" SET expires_at=clock_timestamp()+interval '12 seconds' WHERE id=$1`,[sellerSession]);
    await client.query(`INSERT INTO "Session" VALUES($1,$2,$3,clock_timestamp()+interval '1 hour',NULL)`,[freshSession,ids.seller,`fresh-${freshSession}`]);
  }});
  const pending = await f.service.presign({ listing_id: f.ids.listing, content_type: "image/jpeg", size_bytes: jpeg(8).byteLength, idempotency_key: randomUUID() });
  const key = randomUUID();
  let proxy: Awaited<ReturnType<typeof commitAckProxy>> | undefined;
  let proxied: pg.Pool | undefined;
  try {
    proxy = await commitAckProxy(f.runtimeConnectionString);
    proxied = new pg.Pool({ connectionString: proxy.url, max: 1, options: `-c search_path=${f.db.schema}` });proxied.on("error",()=>{});
    const client=await proxied.connect();client.on("error",()=>{});
    let acknowledgementError:unknown;
    try {
      await client.query("BEGIN");
      const receipt=randomUUID();
      const input={listing_id:f.ids.listing,photo_id:pending.photo_id,expected_version:0,confirmation:"ABANDON_UNFINISHED_UPLOAD" as const,idempotency_key:key};
      const hash=payloadHash("ListingPhotoAbandon.v1",input);
      const principal=(await client.query<{principal:string}>("SELECT enter_auth_v1('ListingPhotoAbandon.v1',$1::uuid,$2::uuid,$1::uuid,$3::uuid,$4,$5,$6::uuid) principal",
        [f.ids.seller,f.session,f.ids.variant,key,hash,receipt])).rows[0]!.principal;
      await client.query("SELECT prepare_write_v1()");
      await client.query("SELECT listing_photo_pending_retire_v1($1::uuid,$2::uuid,0,$3::uuid)",[f.ids.listing,pending.photo_id,f.session]);
      const listing=(await client.query<{version:string;variant_id:string}>(`UPDATE "Listing" SET version=version+1 WHERE id=$1 AND seller_id=$2 AND version=0 AND status='ACTIVE' RETURNING version::text,variant_id`,[f.ids.listing,f.ids.seller])).rows[0]!;
      await client.query('UPDATE "StockVersion" SET version=version+1 WHERE user_id=$1 AND variant_id=$2',[f.ids.seller,listing.variant_id]);
      await client.query(`INSERT INTO "MutationReceipt"(id,principal_id,command,client_key,payload_hash,resource_kind,resource_id,result_version,outcome)
        VALUES($1,$2,'ListingPhotoAbandon.v1',$3,$4,'Listing',$5,$6,'ACCEPTED')`,[receipt,principal,key,hash,f.ids.listing,listing.version]);
      await client.query("SELECT seal_write_v1($1::uuid)",[receipt]);
      proxy.arm();await client.query("COMMIT");
    }
    catch(error) { acknowledgementError=error; }
    finally {client.release(true);}
    process.stdout.write(`abandonment-ack-loss=${acknowledgementError instanceof Error?acknowledgementError.message:String(acknowledgementError)}\n`);
    expect(acknowledgementError).toBeInstanceOf(Error);
    expect(proxy.dropped()).toBe(1);
    const remaining=(await f.db.c.query<{ms:string}>(`SELECT greatest(0,ceil(extract(epoch FROM (expires_at-clock_timestamp()))*1000))::bigint::text ms FROM "Session" WHERE id=$1`,[f.session])).rows[0]!;
    await new Promise(resolve=>setTimeout(resolve,Number(remaining.ms)+25));
    await expect(f.service.abandon({ listing_id: f.ids.listing, photo_id: pending.photo_id, expected_version: 0,
      confirmation: "ABANDON_UNFINISHED_UPLOAD", idempotency_key: key })).rejects.toThrow("FORBIDDEN");
    const freshService=new PhotosService(f.runtime,{user_id:f.ids.seller,session_id:freshSession},f.key,f.s3,
      f.ports.fetchObject,f.ports.promoteObject,f.ports.deleteObject);
    const recovered = await freshService.abandon({ listing_id: f.ids.listing, photo_id: pending.photo_id, expected_version: 0,
      confirmation: "ABANDON_UNFINISHED_UPLOAD", idempotency_key: key });
    expect(recovered).toMatchObject({ abandoned_photo_id: pending.photo_id, accepted: { command: "ListingPhotoAbandon.v1", result_version: 1 } });
    expect((await f.db.c.query(`SELECT
      (SELECT count(*)::int FROM "MutationReceipt" WHERE command='ListingPhotoAbandon.v1' AND client_key=$1) receipts,
      (SELECT count(*)::int FROM "PhysicalCleanupQueue" WHERE opaque_ref=$2) queues,
      (SELECT count(*)::int FROM "PhysicalCleanupPendingUploadBarrier" b JOIN "PhysicalCleanupQueue" q ON q.id=b.queue_id WHERE q.opaque_ref=$2) barriers,
      (SELECT version FROM "Listing" WHERE id=$3) listing_version`, [key,pending.photo_id,f.ids.listing])).rows[0])
      .toEqual({ receipts:1,queues:1,barriers:1,listing_version:1 });
  } finally { await proxied?.end(); await proxy?.close(); await f.close(); }
}, 30_000);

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
