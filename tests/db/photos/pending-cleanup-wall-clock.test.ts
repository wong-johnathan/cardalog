import { randomUUID } from "node:crypto";
import { request } from "node:http";
import { setTimeout as pause } from "node:timers/promises";
import { expect, test, vi } from "vitest";
import { PgRetentionRepository } from "../../../src/server/lifecycle/projection";
import { PhotosService } from "../../../src/server/photos/service";
import { presignConditionalCopy } from "../../../src/server/photos/s3";
import { runPhysicalCleanupBatch, type PhysicalCleanupBackend } from "../../../src/worker/deletion/purge";
import { PendingCleanupFailure, type PendingUploadCleanupBackend } from "../../../src/worker/deletion/pending-cleanup";
import { jpeg, photosFixture } from "./fixture";

vi.mock("server-only", () => ({}));

function heldPut(url:string,body:Buffer):Promise<number> {
  return new Promise((resolve,reject) => {
    const req=request(url,{method:"PUT",headers:{"content-type":"image/jpeg","content-length":String(body.byteLength)}},(response) => {
      response.resume();response.on("end",()=>resolve(response.statusCode ?? 0));
    });
    req.on("error",reject);req.end(body);
  });
}
function heldCopy(url:string,headers:Record<string,string>):Promise<number> {
  return new Promise((resolve,reject) => {
    const req=request(url,{method:"PUT",headers},(response) => {
      response.resume();response.on("end",()=>resolve(response.statusCode ?? 0));
    });
    req.on("error",reject);req.end();
  });
}

test("genuine 600-second boundary retains failed-finalize PUT/COPY writers until drain then verifies complete absence", async () => {
  const f = await photosFixture();
  try {
    const bytes = jpeg(64);
    const pending = await f.service.presign({ listing_id: f.ids.listing, content_type: "image/jpeg", size_bytes: bytes.byteLength, idempotency_key: randomUUID() });
    expect((await fetch(pending.upload_url,{method:"PUT",headers:{"content-type":"image/jpeg"},body:Buffer.from(bytes)})).status).toBe(200);
    const stagingKey=f.store.keys()[0]!;
    f.store.operationLedger.holdNext("PUT");
    const upload = heldPut(pending.upload_url,Buffer.from(bytes));
    await f.store.operationLedger.waitForAdmission("PUT");
    expect(f.store.operationLedger.active()).toEqual([{ kind: "PUT", key: expect.any(String) }]);
    const finalKey=`${f.ids.seller}/${f.ids.listing}/final/${pending.photo_id}`;
    let copyResponse:Promise<number>|undefined;
    const failedFinalize=new PhotosService(f.runtime,{user_id:f.ids.seller,session_id:f.session},f.key,f.s3,f.ports.fetchObject,
      async(source,final,expectedEtag)=>{
        expect([source,final]).toEqual([stagingKey,finalKey]);
        const copy=presignConditionalCopy(f.s3,source,final,expectedEtag);
        f.store.operationLedger.holdNext("COPY");
        copyResponse=heldCopy(copy.url,copy.headers);
        await f.store.operationLedger.waitForAdmission("COPY");
        throw new Error("INJECTED_FINALIZE_ACK_LOSS");
      },f.ports.deleteObject);
    await expect(failedFinalize.finalize({listing_id:f.ids.listing,finalize_token:pending.finalize_token,idempotency_key:randomUUID()}))
      .rejects.toThrow("INJECTED_FINALIZE_ACK_LOSS");
    expect(f.store.operationLedger.active()).toEqual(expect.arrayContaining([{kind:"PUT",key:stagingKey},{kind:"COPY",key:finalKey}]));
    expect((await f.db.c.query(`SELECT finalized_at,(SELECT count(*)::int FROM "MutationReceipt" WHERE command='ListingPhotoFinalize.v1' AND resource_id=$1) receipts
      FROM "ListingPhoto" WHERE id=$1`,[pending.photo_id])).rows).toEqual([{finalized_at:null,receipts:0}]);
    expect(f.store.bytes(stagingKey)).toBeUndefined();
    const generation = "synthetic-map-v1";
    f.store.operationLedger.mapGeneration(pending.photo_id, generation, [stagingKey,finalKey]);

    await f.service.abandon({ listing_id: f.ids.listing, photo_id: pending.photo_id, expected_version: 0,
      confirmation: "ABANDON_UNFINISHED_UPLOAD", idempotency_key: randomUUID() });
    await f.db.c.query(`INSERT INTO "${f.db.schema}_guard".command VALUES($1,'RetentionSweep.v1','SUBJECT_EFFECT',1)`, [f.role]);
    await f.db.c.query(`GRANT EXECUTE ON FUNCTION retention_claim_cleanup_v1(integer),retention_finish_cleanup_v1(uuid,uuid,bigint,boolean,text) TO "${f.role}"`);
    const repository = new PgRetentionRepository(f.pool);
    expect(await repository.claimCleanup(1)).toEqual([]);

    const barrier = (await f.db.c.query<{ not_before_ms: string; remaining_ms: string }>(`SELECT
      (extract(epoch FROM b.not_before)*1000)::bigint::text not_before_ms,
      greatest(0,ceil(extract(epoch FROM (b.not_before-clock_timestamp()))*1000))::bigint::text remaining_ms
      FROM "PhysicalCleanupPendingUploadBarrier" b JOIN "PhysicalCleanupQueue" q ON q.id=b.queue_id WHERE q.opaque_ref=$1`, [pending.photo_id])).rows[0]!;
    const observedStart = Date.now();
    await pause(Number(barrier.remaining_ms) + 25);
    expect(Date.now() - observedStart).toBeGreaterThanOrEqual(Number(barrier.remaining_ms));

    let closureAttempts = 0;
    const backend: PhysicalCleanupBackend & PendingUploadCleanupBackend = {
      evidence: "NON_SECURITY_TEST_DOUBLE", readiness: async () => true,
      remove: async () => { throw new Error("LEGACY_REMOVE_MUST_NOT_RUN"); }, verify: async () => false,
      closeWriters: async (job, nonce) => {
        closureAttempts += 1;
        let evidence: ReturnType<typeof f.store.operationLedger.closeGeneration>;
        try { evidence = f.store.operationLedger.closeGeneration(job.opaque_ref, generation, nonce); }
        catch { throw new PendingCleanupFailure("UNAVAILABLE", "SYNTHETIC_WRITER_STILL_ADMITTED"); }
        return { id: job.id, opaque_ref: job.opaque_ref, generation, nonce,
          closed_at: evidence.closed_at, contract: "WRITERS_CLOSED", proof: evidence.proof };
      },
      verifyWritersClosed: async (closure, job, nonce) => f.store.operationLedger.verifyClosure(job.opaque_ref, closure.generation, nonce, closure.closed_at, closure.proof),
      removePending: async (job, nonce, closure, reauthorize) => {
        await reauthorize();
        const denied = await fetch(pending.upload_url, { method: "PUT", headers: { "content-type": "image/jpeg" }, body: Buffer.from(bytes) });
        if (denied.status !== 403 && denied.status !== 409) throw new Error("SYNTHETIC_FUTURE_WRITE_ADMITTED");
        for(const key of [stagingKey,finalKey]) {
          await reauthorize();
          await fetch(`${f.store.endpoint}/${f.s3.bucket}/${key}`, { method: "DELETE" });
        }
        const evidence = f.store.operationLedger.completeAbsence(job.opaque_ref, closure.generation, nonce, closure.closed_at);
        return { id: job.id, kind: job.kind, opaque_ref: job.opaque_ref, generation: closure.generation, nonce,
          deleted: true, observed_at: evidence.observed_at, contract: "COMPLETE_ABSENCE", proof: evidence.proof };
      },
      verifyCompleteAbsence: async (absence, job, nonce, closure) => f.store.operationLedger.verifyAbsence(job.opaque_ref, closure.generation, nonce, closure.closed_at, absence.observed_at, absence.proof),
    };
    const options = { allowNonSecurity: true, now: () => new Date().toISOString() } as const;
    expect(await runPhysicalCleanupBatch(repository, backend, 1, options)).toMatchObject({ claimed: 1, completed: 0, failed: 1 });
    expect((await f.db.c.query('SELECT state,last_error FROM "PhysicalCleanupQueue" WHERE opaque_ref=$1', [pending.photo_id])).rows)
      .toEqual([{ state: "PENDING", last_error: "UNAVAILABLE" }]);

    f.store.operationLedger.releaseAll();
    expect(await upload).toBe(200);
    expect(await copyResponse!).toBe(200);
    expect(f.store.keys().sort()).toEqual([finalKey,stagingKey].sort());
    const retry = (await f.db.c.query<{ remaining_ms:string; fence:string; attempts:number }>(`SELECT
      greatest(0,ceil(extract(epoch FROM (next_attempt-clock_timestamp()))*1000))::bigint::text remaining_ms,
      fence::text,attempts FROM "PhysicalCleanupQueue" WHERE opaque_ref=$1`, [pending.photo_id])).rows[0]!;
    expect(retry).toMatchObject({ fence: "1", attempts: 1 });
    await pause(Number(retry.remaining_ms) + 25);
    expect(await runPhysicalCleanupBatch(repository, backend, 1, options)).toMatchObject({ claimed: 1, completed: 1, failed: 0 });
    expect(closureAttempts).toBe(2);
    expect(f.store.keys()).toEqual([]);
    expect((await f.db.c.query(`SELECT q.state,q.attempts,count(e.queue_id)::int evidence
      FROM "PhysicalCleanupQueue" q LEFT JOIN "PhysicalCleanupObjectFinishEvidence" e ON e.queue_id=q.id
      WHERE q.opaque_ref=$1 GROUP BY q.id`, [pending.photo_id])).rows)
      .toEqual([{ state: "DONE", attempts: 2, evidence: 1 }]);
  } finally { await f.close(); }
}, 780_000);
