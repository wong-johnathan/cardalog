import { randomUUID } from "node:crypto";
import { expect, test, vi } from "vitest";
import { ListingsService } from "../../../src/server/listings/service";
import { PhotosService } from "../../../src/server/photos/service";
import { photosFixture } from "./fixture";

vi.mock("server-only", () => ({}));

async function fullFixture() {
  const ids = Array.from({ length: 15 }, () => randomUUID());
  const f = await photosFixture({ seed: async (c, listing) => {
    for (const [position, id] of ids.entries()) {
      await c.query(`INSERT INTO "ListingPhoto"(id,listing_id,object_key,position,label,etag,byte_size,finalized_at,upload_token_hash,upload_token_expires_at,upload_token_consumed_at)
        VALUES($1,$2,$3,$4,$5,'fixture-etag',4,'2026-01-01','fixture-hash','2026-01-01','2026-01-01')`,
      [id, listing.listing, `fixture-final-${id}`, position, `label-${position}`]);
    }
  } });
  return { f, ids };
}

test("actual save service preserves all 15 identities and lifecycle facts across reverse, rotate, swap and identity", async () => {
  const { f, ids } = await fullFixture();
  try {
    const frozen = async () => (await f.db.c.query(`SELECT id,listing_id,object_key,etag,byte_size::text,finalized_at,upload_token_hash,
      upload_token_expires_at,upload_token_consumed_at,upload_revoked_at FROM "ListingPhoto" ORDER BY id`)).rows;
    const before = await frozen();
    const swap = [...ids]; [swap[0], swap[14]] = [swap[14]!, swap[0]!];
    const orders = [[...ids].reverse(), [...ids.slice(1), ids[0]!], swap, ids];
    let version = 0;
    for (const [round, order] of orders.entries()) {
      const result = await f.service.save(f.ids.listing, {
        expected_version: version, photos: order.map((photo_id, position) => ({ photo_id, label: `round-${round}-${position}` })),
        idempotency_key: randomUUID(),
      });
      version += 1;
      expect(result.version).toBe(version);
      expect(result.photos.map((photo) => photo.photo_id)).toEqual(order);
      expect(result.photos.map((photo) => photo.position)).toEqual(Array.from({ length: 15 }, (_, index) => index));
      expect(await frozen()).toEqual(before);
    }
    expect((await f.db.c.query(`SELECT count(*)::int n FROM "MutationReceipt" WHERE command='ListingPhotosSave.v1'`)).rows[0].n).toBe(4);
    expect((await f.db.c.query('SELECT count(*)::int n FROM "PhysicalCleanupQueue"')).rows[0].n).toBe(0);
  } finally { await f.close(); }
});

test("save refuses stale, changed-key, foreign, nonowner and closed mutations without partial effects", async () => {
  const { f, ids } = await fullFixture();
  try {
    const first = { expected_version: 0, photos: ids.map((photo_id) => ({ photo_id, label: "saved" })), idempotency_key: "save-matrix" } as const;
    const saved = await f.service.save(f.ids.listing, first);
    await expect(f.service.save(f.ids.listing, { ...first, photos: first.photos.map((photo, index) => ({ ...photo, label: `changed-${index}` })) }))
      .rejects.toThrow("IDEMPOTENCY_CONFLICT");
    await expect(f.service.save(f.ids.listing, { ...first, idempotency_key: randomUUID() })).rejects.toThrow("PREVIEW_STALE");
    await expect(f.buyerService.save(f.ids.listing, { ...first, expected_version: saved.version, idempotency_key: randomUUID() })).rejects.toThrow("NOT_FOUND");
    await expect(f.service.save(f.ids.listing, {
      expected_version: saved.version, photos: [{ photo_id: randomUUID(), label: "foreign" }], idempotency_key: randomUUID(),
    })).rejects.toThrow("PHOTO_SET_MISMATCH");

    await new ListingsService(f.runtime, { user_id: f.ids.seller, session_id: f.session }, f.key)
      .close({ listing_id: f.ids.listing, expected_version: saved.version, idempotency_key: randomUUID() });
    await expect(f.service.save(f.ids.listing, { ...first, expected_version: saved.version + 1, idempotency_key: randomUUID() }))
      .rejects.toThrow("NOT_FOUND");
    expect((await f.db.c.query('SELECT count(*)::int n FROM "PhysicalCleanupQueue"')).rows[0].n).toBe(0);
  } finally { await f.close(); }
});

test("save refuses a pending upload without deleting or moving it", async () => {
  const f = await photosFixture();
  try {
    const pending = await f.service.presign({
      listing_id: f.ids.listing, content_type: "image/jpeg", size_bytes: 4, label: "pending", idempotency_key: randomUUID(),
    });
    await expect(f.service.save(f.ids.listing, { expected_version: 0, photos: [], idempotency_key: randomUUID() }))
      .rejects.toThrow("PHOTO_PENDING");
    expect((await f.db.c.query('SELECT position,label,finalized_at FROM "ListingPhoto" WHERE id=$1', [pending.photo_id])).rows)
      .toEqual([{ position: 0, label: "pending", finalized_at: null }]);
    expect((await f.db.c.query(`SELECT count(*)::int n FROM "MutationReceipt" WHERE command='ListingPhotosSave.v1'`)).rows[0].n).toBe(0);
    expect((await f.db.c.query('SELECT count(*)::int n FROM "PhysicalCleanupQueue"')).rows[0].n).toBe(0);
  } finally { await f.close(); }
});

test("saved PATCH refuses disabled, expired and unverified sellers with zero effects", async () => {
  const { f, ids } = await fullFixture();
  try {
    const attempt = () => f.service.save(f.ids.listing, {
      expected_version: 0, photos: ids.map((photo_id) => ({ photo_id, label: "unchanged" })), idempotency_key: randomUUID(),
    });
    const assertNoEffects = async () => {
      expect((await f.db.c.query('SELECT version FROM "Listing" WHERE id=$1', [f.ids.listing])).rows).toEqual([{ version: 0 }]);
      expect((await f.db.c.query(`SELECT count(*)::int n FROM "MutationReceipt" WHERE command='ListingPhotosSave.v1'`)).rows[0].n).toBe(0);
      expect((await f.db.c.query('SELECT count(*)::int n FROM "PhysicalCleanupQueue"')).rows[0].n).toBe(0);
    };
    await f.db.c.query('ALTER TABLE "User" DISABLE TRIGGER guard_admit');
    await f.db.c.query('UPDATE "User" SET disabled_at=clock_timestamp() WHERE id=$1', [f.ids.seller]);
    await f.db.c.query('ALTER TABLE "User" ENABLE TRIGGER guard_admit');
    await expect(attempt()).rejects.toThrow("FORBIDDEN");
    await assertNoEffects();
    await f.db.c.query('ALTER TABLE "User" DISABLE TRIGGER guard_admit');
    await f.db.c.query('UPDATE "User" SET disabled_at=NULL,google_sub=NULL WHERE id=$1', [f.ids.seller]);
    await f.db.c.query('ALTER TABLE "User" ENABLE TRIGGER guard_admit');
    await expect(attempt()).rejects.toThrow("VERIFICATION_REQUIRED");
    await assertNoEffects();
    await f.db.c.query('ALTER TABLE "User" DISABLE TRIGGER guard_admit');
    await f.db.c.query('UPDATE "User" SET google_sub=$1 WHERE id=$2', [`google-${f.ids.seller}`, f.ids.seller]);
    await f.db.c.query('ALTER TABLE "User" ENABLE TRIGGER guard_admit');
    await f.db.c.query('ALTER TABLE "Session" DISABLE TRIGGER guard_admit');
    await f.db.c.query("UPDATE \"Session\" SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [f.session]);
    await f.db.c.query('ALTER TABLE "Session" ENABLE TRIGGER guard_admit');
    await expect(attempt()).rejects.toThrow("FORBIDDEN");
    await assertNoEffects();
  } finally { await f.close(); }
});

test("real restricted service discovery never escapes to the root Prisma client", async () => {
  const f = await photosFixture();
  try {
    const rootQuery = vi.fn(async () => { throw new Error("ROOT_QUERY_INSIDE_GUARDED_DISCOVERY"); });
    const instrumented = { $transaction: f.runtime.$transaction.bind(f.runtime), $queryRawUnsafe: rootQuery };
    const service = new PhotosService(
      instrumented as never, { user_id: f.ids.seller, session_id: f.session }, f.key, f.s3,
      async () => null, async () => null, async () => {},
    );
    await expect(service.save(f.ids.listing, { expected_version: 0, photos: [], idempotency_key: randomUUID() }))
      .resolves.toMatchObject({ version: 1 });
    expect(rootQuery).not.toHaveBeenCalled();
  } finally { await f.close(); }
});

test("concurrent saves serialize with one CAS winner and one cleanup identity per omitted photo", async () => {
  const { f, ids } = await fullFixture();
  try {
    const attempts = await Promise.allSettled([
      f.service.save(f.ids.listing, { expected_version: 0, photos: [], idempotency_key: randomUUID() }),
      f.service.save(f.ids.listing, { expected_version: 0, photos: [], idempotency_key: randomUUID() }),
    ]);
    expect(attempts.filter((attempt) => attempt.status === "fulfilled")).toHaveLength(1);
    expect(attempts.filter((attempt) => attempt.status === "rejected")).toHaveLength(1);
    expect(String((attempts.find((attempt) => attempt.status === "rejected") as PromiseRejectedResult).reason)).toContain("PREVIEW_STALE");
    expect((await f.db.c.query('SELECT version FROM "Listing" WHERE id=$1', [f.ids.listing])).rows).toEqual([{ version: 1 }]);
    expect((await f.db.c.query('SELECT count(*)::int n FROM "ListingPhoto" WHERE listing_id=$1', [f.ids.listing])).rows[0].n).toBe(0);
    expect((await f.db.c.query('SELECT count(*)::int n,count(DISTINCT opaque_ref)::int unique_n FROM "PhysicalCleanupQueue" WHERE kind=\'OBJECT\'')).rows)
      .toEqual([{ n: ids.length, unique_n: ids.length }]);
    expect((await f.db.c.query(`SELECT count(*)::int n FROM "MutationReceipt" WHERE command='ListingPhotosSave.v1'`)).rows[0].n).toBe(1);
  } finally { await f.close(); }
});

test("save racing listing close has one serial winner and never commits an unqueued photo removal", async () => {
  const photoId = randomUUID();
  const f = await photosFixture({ seed: async (c, listing) => {
    await c.query(`INSERT INTO "ListingPhoto"(id,listing_id,object_key,position,label,etag,byte_size,finalized_at)
      VALUES($1,$2,$3,0,'race','fixture-etag',4,'2026-01-01')`, [photoId, listing.listing, `fixture-final-${photoId}`]);
  } });
  try {
    const outcomes = await Promise.allSettled([
      f.service.save(f.ids.listing, { expected_version: 0, photos: [], idempotency_key: randomUUID() }),
      new ListingsService(f.runtime, { user_id: f.ids.seller, session_id: f.session }, f.key)
        .close({ listing_id: f.ids.listing, expected_version: 0, idempotency_key: randomUUID() }),
    ]);
    expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
    expect(outcomes.filter((outcome) => outcome.status === "rejected")).toHaveLength(1);
    const photoCount = (await f.db.c.query('SELECT count(*)::int n FROM "ListingPhoto" WHERE listing_id=$1', [f.ids.listing])).rows[0].n as number;
    const queueCount = (await f.db.c.query('SELECT count(*)::int n FROM "PhysicalCleanupQueue" WHERE kind=\'OBJECT\'')).rows[0].n as number;
    expect([photoCount, queueCount]).toEqual(photoCount === 0 ? [0, 1] : [1, 0]);
    expect((await f.db.c.query('SELECT version FROM "Listing" WHERE id=$1', [f.ids.listing])).rows).toEqual([{ version: 1 }]);
  } finally { await f.close(); }
});