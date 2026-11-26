import { randomUUID } from "node:crypto";
import { expect, test, vi } from "vitest";
import { PgRetentionRepository } from "../../../src/server/lifecycle/projection";
import { runPhysicalCleanupBatch, type PhysicalCleanupBackend } from "../../../src/worker/deletion/purge";
import { photosFixture } from "./fixture";

vi.mock("server-only", () => ({}));

const now = "2026-01-01T00:00:00.000001Z";
const options = { allowNonSecurity: true, now: () => now } as const;

async function removedPhotoFixture() {
  const photoId = randomUUID();
  const f = await photosFixture({ seed: async (c, ids) => {
    await c.query(`INSERT INTO "ListingPhoto"(id,listing_id,object_key,position,label,etag,byte_size,finalized_at)
      VALUES($1,$2,$3,0,'recovery','fixture-etag',4,'2026-01-01')`, [photoId, ids.listing, `fixture-final-${photoId}`]);
  } });
  await f.db.c.query(`INSERT INTO "${f.db.schema}_guard".command VALUES($1,'RetentionSweep.v1','SUBJECT_EFFECT',1)`, [f.role]);
  await f.db.c.query(`GRANT EXECUTE ON FUNCTION retention_claim_cleanup_v1(integer),retention_finish_cleanup_v1(uuid,uuid,bigint,boolean,text),retention_finish_object_cleanup_verified_v1(uuid,uuid,bigint),retention_authorize_object_cleanup_v1(uuid,uuid,bigint) TO "${f.role}"`);
  await f.service.save(f.ids.listing, { expected_version: 0, photos: [], idempotency_key: randomUUID() });
  return { f, photoId };
}

async function retryNow(f: Awaited<ReturnType<typeof photosFixture>>) {
  await f.db.c.query('ALTER TABLE "PhysicalCleanupQueue" DISABLE TRIGGER guard_admit');
  await f.db.c.query("UPDATE \"PhysicalCleanupQueue\" SET next_attempt=clock_timestamp()-interval '1 second',lease_until=NULL WHERE state='PENDING'");
  await f.db.c.query('ALTER TABLE "PhysicalCleanupQueue" ENABLE TRIGGER guard_admit');
}

test("partial all-version deletion remains discoverable and a higher fence proves fresh complete absence", async () => {
  const { f, photoId } = await removedPhotoFixture();
  try {
    const repository = new PgRetentionRepository(f.pool);
    const versions = new Set(["legacy", "current"]);
    let calls = 0;
    const backend: PhysicalCleanupBackend = {
      evidence: "NON_SECURITY_TEST_DOUBLE",
      readiness: async () => true,
      remove: async (job, nonce) => {
        calls += 1;
        if (calls === 1) {
          versions.delete("legacy");
          throw new Error("PROCESS_TERMINATED_DURING_MULTI_VERSION_DELETE");
        }
        versions.delete("current");
        return { id: job.id, opaque_ref: job.opaque_ref, kind: job.kind, nonce, deleted: true, observed_at: now, proof: "SYNTHETIC_FRESH_COMPLETE_INVENTORY" };
      },
      verify: async () => versions.size === 0,
    };

    expect(await runPhysicalCleanupBatch(repository, backend, 1, options)).toMatchObject({ claimed: 1, completed: 0, failed: 1 });
    expect([...versions]).toEqual(["current"]);
    expect((await f.db.c.query('SELECT id,opaque_ref,state,fence::text,attempts FROM "PhysicalCleanupQueue"')).rows)
      .toEqual([expect.objectContaining({ opaque_ref: photoId, state: "PENDING", fence: "1", attempts: 1 })]);

    await retryNow(f);
    expect(await runPhysicalCleanupBatch(repository, backend, 1, options)).toMatchObject({ claimed: 1, completed: 1, failed: 0 });
    expect([...versions]).toEqual([]);
    expect(calls).toBe(2);
    expect((await f.db.c.query('SELECT opaque_ref,state,fence::text,attempts FROM "PhysicalCleanupQueue"')).rows)
      .toEqual([{ opaque_ref: photoId, state: "DONE", fence: "2", attempts: 2 }]);
    expect((await f.db.c.query('SELECT count(*)::int n FROM "ListingPhoto" WHERE id=$1', [photoId])).rows[0].n).toBe(0);
  } finally { await f.close(); }
}, 30000);

test("termination after version deletion but before verification retries idempotently and proves fresh absence", async () => {
  const { f, photoId } = await removedPhotoFixture();
  try {
    const repository = new PgRetentionRepository(f.pool);
    const versions = new Set(["legacy", "current"]);
    let removes = 0;
    let verifications = 0;
    const backend: PhysicalCleanupBackend = {
      evidence: "NON_SECURITY_TEST_DOUBLE",
      readiness: async () => true,
      remove: async (job, nonce) => {
        removes += 1;
        versions.clear();
        return { id: job.id, opaque_ref: job.opaque_ref, kind: job.kind, nonce, deleted: true, observed_at: now, proof: "SYNTHETIC_COMPLETE_ABSENCE" };
      },
      verify: async () => {
        verifications += 1;
        if (verifications === 1) throw new Error("PROCESS_TERMINATED_AFTER_DELETE_BEFORE_VERIFY");
        return versions.size === 0;
      },
    };

    expect(await runPhysicalCleanupBatch(repository, backend, 1, options)).toMatchObject({ claimed: 1, completed: 0, failed: 1 });
    expect([...versions]).toEqual([]);
    expect((await f.db.c.query('SELECT opaque_ref,state,fence::text,attempts FROM "PhysicalCleanupQueue"')).rows)
      .toEqual([{ opaque_ref: photoId, state: "PENDING", fence: "1", attempts: 1 }]);

    await retryNow(f);
    expect(await runPhysicalCleanupBatch(repository, backend, 1, options)).toMatchObject({ claimed: 1, completed: 1, failed: 0 });
    expect(removes).toBe(2);
    expect(verifications).toBe(2);
    expect((await f.db.c.query('SELECT opaque_ref,state,fence::text,attempts FROM "PhysicalCleanupQueue"')).rows)
      .toEqual([{ opaque_ref: photoId, state: "DONE", fence: "2", attempts: 2 }]);
  } finally { await f.close(); }
}, 30000);

test("authorization refusal has zero external effects and invalid receipt cannot finish cleanup", async () => {
  const { f } = await removedPhotoFixture();
  try {
    const repository = new PgRetentionRepository(f.pool);
    let removes = 0;
    const backend: PhysicalCleanupBackend = {
      evidence: "NON_SECURITY_TEST_DOUBLE",
      readiness: async () => true,
      remove: async (job, nonce) => {
        removes += 1;
        return { id: job.id, opaque_ref: randomUUID(), kind: job.kind, nonce, deleted: true, observed_at: now, proof: "MISMATCHED_HANDLE" };
      },
      verify: async () => true,
    };
    const denied = {
      claimCleanup: repository.claimCleanup.bind(repository),
      authorizeObjectCleanupV2: async () => { throw new Error("FORGED_AUTHORIZATION"); },
      finishCleanup: repository.finishCleanup.bind(repository),
    };
    expect(await runPhysicalCleanupBatch(denied, backend, 1, options)).toMatchObject({ claimed: 1, completed: 0, failed: 1 });
    expect(removes).toBe(0);
    await retryNow(f);
    expect(await runPhysicalCleanupBatch(repository, backend, 1, options)).toMatchObject({ claimed: 1, completed: 0, failed: 1 });
    expect(removes).toBe(1);
    expect((await f.db.c.query('SELECT state,attempts,last_error FROM "PhysicalCleanupQueue"')).rows)
      .toEqual([{ state: "QUARANTINED", attempts: 2, last_error: "INVARIANT_FAILURE" }]);
  } finally { await f.close(); }
}, 30000);

test("lost finish acknowledgement preserves committed DONE and cannot cause duplicate external deletion", async () => {
  const { f } = await removedPhotoFixture();
  try {
    const repository = new PgRetentionRepository(f.pool);
    let removes = 0;
    let drop = true;
    const ackDroppingRepository = {
      claimCleanup: repository.claimCleanup.bind(repository),
      authorizeObjectCleanupV2: repository.authorizeObjectCleanupV2.bind(repository),
      finishPendingUploadCleanup: repository.finishPendingUploadCleanup.bind(repository),
      finishCleanup: async (...args: Parameters<PgRetentionRepository["finishCleanup"]>) => {
        await repository.finishCleanup(...args);
        if (drop) { drop = false; throw new Error("INJECTED_FINISH_ACK_LOSS"); }
      },
    };
    const backend: PhysicalCleanupBackend = {
      evidence: "NON_SECURITY_TEST_DOUBLE", readiness: async () => true,
      remove: async (job, nonce) => {
        removes += 1;
        return { id: job.id, opaque_ref: job.opaque_ref, kind: job.kind, nonce, deleted: true, observed_at: now, proof: "SYNTHETIC_COMPLETE_ABSENCE" };
      },
      verify: async () => true,
    };
    await expect(runPhysicalCleanupBatch(ackDroppingRepository, backend, 1, options)).rejects.toThrow();
    expect((await f.db.c.query('SELECT state,attempts,fence::text FROM "PhysicalCleanupQueue"')).rows)
      .toEqual([{ state: "DONE", attempts: 1, fence: "1" }]);
    expect(await runPhysicalCleanupBatch(repository, backend, 1, options)).toMatchObject({ claimed: 0, completed: 0, failed: 0 });
    expect(removes).toBe(1);
  } finally { await f.close(); }
}, 30000);
