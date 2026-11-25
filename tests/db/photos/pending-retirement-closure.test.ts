import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { photosFixture, jpeg } from "./fixture";
import { PgRetentionRepository } from "../../../src/server/lifecycle/projection";

vi.mock("server-only", () => ({}));

describe("pending upload retirement closure regressions", () => {
  let f: Awaited<ReturnType<typeof photosFixture>>;
  const sameOwnerListing = randomUUID();
  const otherOwnerListing = randomUUID();
  const presignKey = randomUUID();
  const abandonKey = randomUUID();
  let photoId: string;

  beforeAll(async () => {
    f = await photosFixture({ seed: async (client, ids) => {
      await client.query(
        `INSERT INTO "Listing"(id,seller_id,variant_id,condition,quantity,unit_price_cents,status)
         VALUES ($1,$2,$3,'LP',0,150,'ACTIVE'),($4,$5,$3,'LP',0,150,'ACTIVE')`,
        [sameOwnerListing, ids.seller, ids.variant, otherOwnerListing, ids.buyer],
      );
    } });
    const pending = await f.service.presign({
      listing_id: f.ids.listing,
      content_type: "image/jpeg",
      size_bytes: jpeg(16).byteLength,
      idempotency_key: presignKey,
    });
    photoId = pending.photo_id;
    await f.service.abandon({
      listing_id: f.ids.listing,
      photo_id: photoId,
      expected_version: 0,
      confirmation: "ABANDON_UNFINISHED_UPLOAD",
      idempotency_key: abandonKey,
    });
  }, 60_000);

  afterAll(async () => { if (f) await f.close(); });

  for (const name of ["retention_authorize_object_cleanup_v1", "retention_finish_object_cleanup_verified_v1"]) {
    test(`installed ${name} contains the marked-upload refusal`, async () => {
      const result = await f.db.c.query(
        `SELECT p.prosrc FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
         WHERE n.nspname=$1 AND p.proname=$2`,
        [f.db.schema, name],
      );
      expect(result.rows[0].prosrc).toContain("PhysicalCleanupPendingUploadBarrier");
    });
  }

  test("original committed presign remains correlated after explicit abandonment", async () => {
    const result = await f.service.reconcile({
      listing_id: f.ids.listing,
      photo_ids: [photoId],
      mutation: { command: "ListingPhotoPresign.v1", idempotency_key: presignKey },
      probe_photo_id: null,
    });
    expect(result.mutation).toMatchObject({ state: "COMMITTED", photo_id: photoId });
    expect(result.mutation?.accepted?.resource_id).toBe(photoId);
  });

  test.each([
    ["same owner", sameOwnerListing, "seller"],
    ["different owner", otherOwnerListing, "buyer"],
  ] as const)("abandon receipt cannot be rebound to a %s listing", async (_label, listingId, actor) => {
    const service = actor === "seller" ? f.service : f.buyerService;
    const result = await service.reconcile({
      listing_id: listingId,
      photo_ids: [photoId],
      mutation: { command: "ListingPhotoAbandon.v1", idempotency_key: abandonKey },
      probe_photo_id: null,
    });
    expect(result.mutation).toMatchObject({ state: "NOT_COMMITTED_OBSERVED", accepted: null, photo_id: null });
    expect(result.selected).toEqual([{ photo_id: photoId, state: "ABSENT" }]);
  });

  test("direct SQL and DTO boundaries reject unsorted, duplicate, null and extra selection fields", async () => {
    const first = randomUUID();
    const second = randomUUID();
    const unsorted = [first, second].sort().reverse();
    await expect(f.service.reconcile({
      listing_id: f.ids.listing,
      photo_ids: unsorted,
      mutation: null,
      probe_photo_id: null,
    })).rejects.toThrow();

    const selections = [
      { photo_ids: unsorted, mutation: null },
      { photo_ids: [first, first], mutation: null },
      { photo_ids: [], mutation: { command: null, idempotency_key: randomUUID() } },
      { photo_ids: [], mutation: { command: "ListingPhotoPresign.v1", idempotency_key: null } },
      { photo_ids: [], mutation: null, extra: true },
    ];
    for (const selection of selections) {
      await f.pool.query("BEGIN TRANSACTION ISOLATION LEVEL READ COMMITTED READ ONLY");
      try {
        await expect(f.pool.query(
          "SELECT listing_photo_reconcile_v1($1::uuid,$2::uuid,$3::uuid,$4::jsonb)",
          [f.ids.seller, f.session, f.ids.listing, selection],
        )).rejects.toThrow();
      } finally {
        await f.pool.query("ROLLBACK");
      }
    }
  });
});

test("restricted old cleanup entries reject a legitimately claimed marked job", async () => {
  const queueId = randomUUID();
  const photoId = randomUUID();
  const receiptId = randomUUID();
  const f = await photosFixture({ seed: async (client) => {
    await client.query(`INSERT INTO "PhysicalCleanupQueue"(id,kind,opaque_ref,cutoff,state,next_attempt,fence,attempts)
      VALUES($1,'OBJECT',$2,clock_timestamp()-interval '1 hour','PENDING',clock_timestamp()-interval '1 second',0,0)`, [queueId, photoId]);
    await client.query(`INSERT INTO "PhysicalCleanupPendingUploadBarrier"(queue_id,receipt_id,not_before,verification_contract)
      VALUES($1,$2,clock_timestamp()-interval '1 second','PENDING_UPLOAD_WRITERS_CLOSED_V1')`, [queueId, receiptId]);
  } });
  try {
    await f.db.c.query(`INSERT INTO "${f.db.schema}_guard".command VALUES($1,'RetentionSweep.v1','SUBJECT_EFFECT',1)`, [f.role]);
    await f.db.c.query(`GRANT EXECUTE ON FUNCTION retention_claim_cleanup_v1(integer),retention_authorize_object_cleanup_v1(uuid,uuid,bigint),retention_finish_object_cleanup_verified_v1(uuid,uuid,bigint) TO "${f.role}"`);
    const claimed = await new PgRetentionRepository(f.pool).claimCleanup(1);
    expect(claimed).toHaveLength(1);
    const job = claimed[0]!;
    expect(job.id).toBe(queueId);
    await expect(f.pool.query(
      "SELECT retention_authorize_object_cleanup_v1($1::uuid,$2::uuid,$3::bigint)",
      [job.id, job.run_id, job.fence],
    )).rejects.toThrow();
    await expect(f.pool.query(
      "SELECT retention_finish_object_cleanup_verified_v1($1::uuid,$2::uuid,$3::bigint)",
      [job.id, job.run_id, job.fence],
    )).rejects.toThrow();
    const state = await f.db.c.query("SELECT state FROM \"PhysicalCleanupQueue\" WHERE id=$1", [queueId]);
    expect(state.rows[0].state).toBe("RUNNING");
  } finally { await f.close(); }
});
