import { randomUUID } from "node:crypto";
import { request } from "node:http";
import { setTimeout as pause } from "node:timers/promises";
import { expect, test, vi } from "vitest";
import { PgRetentionRepository } from "../../../src/server/lifecycle/projection";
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

test("genuine 600-second boundary retains an admitted PUT until writer drain then verifies complete absence", async () => {
  const f = await photosFixture();
  try {
    const bytes = jpeg(64);
    const pending = await f.service.presign({ listing_id: f.ids.listing, content_type: "image/jpeg", size_bytes: bytes.byteLength, idempotency_key: randomUUID() });
    f.store.operationLedger.holdNext("PUT");
    const upload = heldPut(pending.upload_url,Buffer.from(bytes));
    await f.store.operationLedger.waitForAdmission("PUT");
    expect(f.store.operationLedger.active()).toEqual([{ kind: "PUT", key: expect.any(String) }]);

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
        if (f.store.operationLedger.active().some((operation) => operation.key)) throw new PendingCleanupFailure("UNAVAILABLE", "SYNTHETIC_WRITER_STILL_ADMITTED");
        return { id: job.id, opaque_ref: job.opaque_ref, generation: "synthetic-map-v1", nonce,
          closed_at: new Date().toISOString(), contract: "WRITERS_CLOSED", proof: "SYNTHETIC_LEDGER_DRAINED" };
      },
      verifyWritersClosed: async () => f.store.operationLedger.active().length === 0,
      removePending: async (job, nonce, closure, reauthorize) => {
        await reauthorize();
        for (const key of f.store.keys()) await fetch(`${f.store.endpoint}/${f.s3.bucket}/${key}`, { method: "DELETE" });
        return { id: job.id, kind: job.kind, opaque_ref: job.opaque_ref, generation: closure.generation, nonce,
          deleted: true, observed_at: new Date().toISOString(), contract: "COMPLETE_ABSENCE", proof: "SYNTHETIC_ALL_KEYS_ABSENT" };
      },
      verifyCompleteAbsence: async () => f.store.keys().length === 0,
    };
    const options = { allowNonSecurity: true, now: () => new Date().toISOString() } as const;
    expect(await runPhysicalCleanupBatch(repository, backend, 1, options)).toMatchObject({ claimed: 1, completed: 0, failed: 1 });
    expect((await f.db.c.query('SELECT state,last_error FROM "PhysicalCleanupQueue" WHERE opaque_ref=$1', [pending.photo_id])).rows)
      .toEqual([{ state: "PENDING", last_error: "UNAVAILABLE" }]);

    f.store.operationLedger.releaseAll();
    expect(await upload).toBe(200);
    expect(f.store.keys()).toHaveLength(1);
    await f.db.c.query('ALTER TABLE "PhysicalCleanupQueue" DISABLE TRIGGER guard_admit');
    await f.db.c.query(`UPDATE "PhysicalCleanupQueue" SET next_attempt=clock_timestamp()-interval '1 second' WHERE opaque_ref=$1`, [pending.photo_id]);
    await f.db.c.query('ALTER TABLE "PhysicalCleanupQueue" ENABLE TRIGGER guard_admit');
    expect(await runPhysicalCleanupBatch(repository, backend, 1, options)).toMatchObject({ claimed: 1, completed: 1, failed: 0 });
    expect(closureAttempts).toBe(2);
    expect(f.store.keys()).toEqual([]);
    expect((await f.db.c.query(`SELECT q.state,q.attempts,count(e.queue_id)::int evidence
      FROM "PhysicalCleanupQueue" q LEFT JOIN "PhysicalCleanupObjectFinishEvidence" e ON e.queue_id=q.id
      WHERE q.opaque_ref=$1 GROUP BY q.id`, [pending.photo_id])).rows)
      .toEqual([{ state: "DONE", attempts: 2, evidence: 1 }]);
  } finally { await f.close(); }
}, 660_000);
