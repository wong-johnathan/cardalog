import { describe, expect, test, vi } from "vitest";
import { createHash, randomUUID } from "node:crypto";
import { photosFixture, jpeg, png } from "./fixture";
import { ListingsService } from "../../../src/server/listings/service";
import { PhotosService } from "../../../src/server/photos/service";

vi.mock("server-only", () => ({}));

const lifecycleFields = ["etag", "byte_size", "finalized_at", "upload_token_hash", "upload_token_expires_at", "upload_token_consumed_at", "upload_revoked_at"];
const expectNoLifecycleFields = (payload: unknown) => {
  const serialized = JSON.stringify(payload);
  for (const field of lifecycleFields) expect(serialized).not.toContain(`"${field}"`);
  expect(serialized).not.toContain('"object_key"');
};
const uploadKey = (url: string, bucket: string) => decodeURIComponent(new URL(url).pathname.slice(`/${bucket}/`.length));
const storedKey = async (f: Awaited<ReturnType<typeof photosFixture>>, photoId: string) =>
  (await f.db.c.query('SELECT object_key FROM "ListingPhoto" WHERE id=$1', [photoId])).rows[0].object_key as string;

// B5 photos: real SigV4 presigned PUT into a disposable S3-compatible store,
// server-side MIME/size verification on finalize, server-owned order, the
// durable upload lifecycle (freeze/ETag, revocation, orphan control), and the
// verified-seller + owner/session boundaries.
describe("B5 photos service (ListingPhoto via LISTING recipe)", () => {
  async function uploadAndFinalize(
    f: Awaited<ReturnType<typeof photosFixture>>,
    contentType: "image/jpeg" | "image/png" | "image/webp" = "image/jpeg",
    bytes: Uint8Array = jpeg(16), idempotencyKey: string = randomUUID(),
  ) {
    const pre = await f.service.presign({
      listing_id: f.ids.listing, content_type: contentType, size_bytes: bytes.byteLength,
      label: `photo-${bytes.byteLength}`, idempotency_key: randomUUID(),
    });
    const put = await fetch(pre.upload_url, { method: "PUT", body: Buffer.from(bytes), headers: { "content-type": contentType } });
    expect(put.status).toBe(200);
    const done = await f.service.finalize({ listing_id: f.ids.listing, finalize_token: pre.finalize_token, idempotency_key: idempotencyKey });
    return { pre, done };
  }

  test("presign -> real upload -> finalize freezes the object and survives reload (server-owned order)", async () => {
    const f = await photosFixture();
    try {
      const { pre, done } = await uploadAndFinalize(f);
      expect(done.photos).toHaveLength(1);
      expect(done.photos[0]).toMatchObject({ position: 0 });
      const finalKey = await storedKey(f, pre.photo_id);
      const stagingKey = uploadKey(pre.upload_url, f.s3.bucket);
      expect(finalKey).not.toBe(stagingKey);
      expect(finalKey).toContain(`/final/${pre.photo_id}`);
      expect(done.photos[0]!.photo_id).toMatch(/^[0-9a-f-]{36}$/);
      expect(f.store.keys()).toContain(finalKey);
      expect(f.store.keys()).not.toContain(stagingKey);
      // Frozen facts: ETag + exact byte size are bound at finalize.
      const rows = await f.db.c.query('SELECT position,label,object_key,etag,byte_size::bigint,finalized_at,upload_token_consumed_at FROM "ListingPhoto" WHERE listing_id=$1 ORDER BY position', [f.ids.listing]);
      expect(rows.rows).toHaveLength(1);
      expect(rows.rows[0].etag).toMatch(/^"[0-9a-f]{64}"$/);
      expect(rows.rows[0].byte_size).toBe("20");
      expect(rows.rows[0].finalized_at).not.toBeNull();
      expect(rows.rows[0].upload_token_consumed_at).not.toBeNull();
      // Every browser read exposes only an opaque same-origin URL.
      const seller = new ListingsService(f.runtime, { user_id: f.ids.seller, session_id: f.session }, f.key);
      const read = await seller.readSeller(f.ids.listing);
      expect(read.photos).toHaveLength(1);
      expect(read.photos[0]!.image_url).toBe(`/api/photos/${pre.photo_id}`);
      const pub = await seller.readPublic(f.ids.listing);
      expect(pub.photos[0]).not.toHaveProperty("object_key");
      expect(pub.photos[0]).toMatchObject({ position: 0, photo_id: done.photos[0]!.photo_id });
      expect(Object.keys(pub.photos[0]!).sort()).toEqual(["image_url", "label", "photo_id", "position"]);
      expect(Object.keys(read.photos[0]!).sort()).toEqual(["image_url", "label", "photo_id", "position"]);
      expectNoLifecycleFields(pub);
      expectNoLifecycleFields(read);
      expectNoLifecycleFields(done);
    } finally { await f.close(); }
  });

  test("same-key presign recovery keeps the original absolute upload deadline", async () => {
    const f = await photosFixture();
    try {
      const request = {
        listing_id: f.ids.listing,
        content_type: "image/jpeg" as const,
        size_bytes: jpeg(16).byteLength,
        idempotency_key: randomUUID(),
      };
      const first = await f.service.presign(request);
      await new Promise((resolve) => setTimeout(resolve, 1_100));
      const recovered = await f.service.presign(request);
      const signedDeadline = (url: string) => {
        const parsed = new URL(url);
        const raw = parsed.searchParams.get("X-Amz-Date")!;
        const signedAt = Date.parse(`${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)}T${raw.slice(9, 11)}:${raw.slice(11, 13)}:${raw.slice(13, 15)}Z`);
        return signedAt + Number(parsed.searchParams.get("X-Amz-Expires")) * 1_000;
      };
      expect(recovered.photo_id).toBe(first.photo_id);
      expect(recovered.finalize_token).toBe(first.finalize_token);
      expect(recovered.expires_at).toBe(first.expires_at);
      expect(signedDeadline(recovered.upload_url)).toBe(signedDeadline(first.upload_url));
      expect(signedDeadline(recovered.upload_url)).toBe(Date.parse(first.expires_at));
    } finally { await f.close(); }
  });

  test("owner can reconcile and explicitly abandon exactly one pending upload", async () => {
    const f = await photosFixture();
    try {
      const pending = await f.service.presign({
        listing_id: f.ids.listing,
        content_type: "image/jpeg",
        size_bytes: jpeg(16).byteLength,
        label: "unfinished",
        idempotency_key: randomUUID(),
      });
      const before = await f.service.reconcile({
        listing_id: f.ids.listing,
        photo_ids: [pending.photo_id],
        mutation: null,
        probe_photo_id: null,
      });
      expect(before.pending).toEqual([expect.objectContaining({ photo_id: pending.photo_id, state: "ACTIVE", bytes: "UNOBSERVED" })]);
      expect(before.capacity).toEqual({ limit: 15, occupied: 1, available: 14 });

      const request = {
        listing_id: f.ids.listing,
        photo_id: pending.photo_id,
        expected_version: 0,
        confirmation: "ABANDON_UNFINISHED_UPLOAD" as const,
        idempotency_key: randomUUID(),
      };
      const abandoned = await f.service.abandon(request);
      expect(abandoned.abandoned_photo_id).toBe(pending.photo_id);
      expect(abandoned.accepted).toMatchObject({ command: "ListingPhotoAbandon.v1", resource_kind: "Listing", resource_id: f.ids.listing, result_version: 1, outcome: "ACCEPTED" });
      expect(abandoned.current.capacity).toEqual({ limit: 15, occupied: 0, available: 15 });
      expect(abandoned.current.selected).toEqual([{ photo_id: pending.photo_id, state: "ABANDONED" }]);

      const replay = await f.service.abandon(request);
      expect(replay).toEqual(abandoned);
      const effects = await f.db.c.query(`SELECT
        (SELECT count(*)::int FROM "ListingPhoto" WHERE id=$1::uuid) photos,
        (SELECT count(*)::int FROM "PhysicalCleanupQueue" WHERE kind='OBJECT' AND opaque_ref=$1::text) queues,
        (SELECT count(*)::int FROM "PhysicalCleanupPendingUploadBarrier" b JOIN "PhysicalCleanupQueue" q ON q.id=b.queue_id WHERE q.opaque_ref=$1::text) barriers,
        (SELECT count(*)::int FROM "MutationReceipt" WHERE command='ListingPhotoAbandon.v1' AND resource_id=$2) receipts,
        (SELECT version FROM "Listing" WHERE id=$2) listing_version`, [pending.photo_id, f.ids.listing]);
      expect(effects.rows[0]).toEqual({ photos: 0, queues: 1, barriers: 1, receipts: 1, listing_version: 1 });
    } finally { await f.close(); }
  });

  test("a late PUT can mutate only staging and cannot change the published object", async () => {
    const f = await photosFixture();
    try {
      const original = jpeg(16);
      const { pre, done } = await uploadAndFinalize(f, "image/jpeg", original);
      expect(done.photos[0]!.image_url).toBe(`/api/photos/${pre.photo_id}`);
      const finalKey = await storedKey(f, pre.photo_id);
      const stagingKey = uploadKey(pre.upload_url, f.s3.bucket);
      const late = await fetch(pre.upload_url, { method: "PUT", body: Buffer.from(png(12)), headers: { "content-type": "image/jpeg" } });
      expect(late.status).toBe(200);
      expect(f.store.bytes(finalKey)).toEqual(Buffer.from(original));
      expect(f.store.bytes(stagingKey)).toEqual(Buffer.from(png(12)));
      const swept = await f.service.sweepStaging(10);
      expect(swept).toMatchObject({ inspected: 1, deleted: 1 });
      expect(f.store.keys()).toContain(finalKey);
      expect(f.store.keys()).not.toContain(stagingKey);
    } finally { await f.close(); }
  });

  test("staging sweep preserves live capabilities and deletes only terminal or expired staging", async () => {
    const f = await photosFixture();
    try {
      const bytes = jpeg(16);
      const pending = await f.service.presign({ listing_id: f.ids.listing, content_type: "image/jpeg", size_bytes: bytes.byteLength, idempotency_key: randomUUID() });
      await fetch(pending.upload_url, { method: "PUT", body: Buffer.from(bytes), headers: { "content-type": "image/jpeg" } });
      const pendingKey = uploadKey(pending.upload_url, f.s3.bucket);
      expect(await f.service.sweepStaging(10)).toEqual({ inspected: 0, deleted: 0 });
      expect(f.store.keys()).toContain(pendingKey);
      const pendingEtag = `"${createHash("sha256").update(bytes).digest("hex")}"`;
      const unpublishedFinal = pendingKey.replace("/staging/", "/final/");
      expect(f.store.promote(pendingKey, unpublishedFinal, pendingEtag, bytes.byteLength)).not.toBeNull();

      await f.db.c.query('ALTER TABLE "ListingPhoto" DISABLE TRIGGER guard_admit');
      await f.db.c.query('UPDATE "ListingPhoto" SET upload_token_expires_at=clock_timestamp()-interval \'1 second\' WHERE id=$1', [pending.photo_id]);
      await f.db.c.query('ALTER TABLE "ListingPhoto" ENABLE TRIGGER guard_admit');
      expect(await f.service.sweepStaging(10)).toEqual({ inspected: 1, deleted: 1 });
      expect(f.store.keys()).not.toContain(pendingKey);
      expect(f.store.keys()).not.toContain(unpublishedFinal);
      expect(await f.service.sweepStaging(10)).toEqual({ inspected: 1, deleted: 1 });
    } finally { await f.close(); }
  });

  test("server-owned order: positions are allocated by the server, not the client", async () => {
    const f = await photosFixture();
    try {
      for (let i = 0; i < 3; i++) await uploadAndFinalize(f, "image/jpeg", jpeg(16), `order-${i}`);
      const rows = await f.db.c.query('SELECT position FROM "ListingPhoto" WHERE listing_id=$1 ORDER BY position', [f.ids.listing]);
      expect(rows.rows.map((r: { position: number }) => r.position)).toEqual([0, 1, 2]);
      // The presign request schema has no position field: a client cannot set it.
      const photos = await new ListingsService(f.runtime, { user_id: f.ids.seller, session_id: f.session }, f.key).readSeller(f.ids.listing);
      expect(photos.photos.map((p) => p.position)).toEqual([0, 1, 2]);
    } finally { await f.close(); }
  });

  test("rejects invalid content: server-side MIME sniff, not the client claim", async () => {
    const f = await photosFixture();
    try {
      await expect(uploadAndFinalize(f, "image/jpeg", png(16))).rejects.toThrow("PHOTO_MIME");
      expect(f.store.keys()).toHaveLength(0);
      const rows = await f.db.c.query('SELECT count(*)::int n FROM "ListingPhoto" WHERE finalized_at IS NOT NULL', []);
      expect(rows.rows[0].n).toBe(0);
    } finally { await f.close(); }
  });

  test("rejects a size mismatch (uploaded bytes differ from the signed size)", async () => {
    const f = await photosFixture();
    try {
      const pre = await f.service.presign({ listing_id: f.ids.listing, content_type: "image/jpeg", size_bytes: 10, idempotency_key: randomUUID() });
      const put = await fetch(pre.upload_url, { method: "PUT", body: Buffer.from(jpeg(16)), headers: { "content-type": "image/jpeg" } });
      expect(put.status).toBe(200);
      await expect(f.service.finalize({ listing_id: f.ids.listing, finalize_token: pre.finalize_token, idempotency_key: randomUUID() })).rejects.toThrow("PHOTO_SIZE");
      expect(f.store.keys()).not.toContain(uploadKey(pre.upload_url, f.s3.bucket));
    } finally { await f.close(); }
  });

  test("rejects a presign above 5 MiB and a 16th photo (count)", async () => {
    const f = await photosFixture();
    try {
      await expect(f.service.presign({ listing_id: f.ids.listing, content_type: "image/jpeg", size_bytes: 5 * 1024 * 1024 + 1, idempotency_key: randomUUID() })).rejects.toThrow();
      for (let i = 0; i < 15; i++) await uploadAndFinalize(f, "image/jpeg", jpeg(16), `count-${i}`);
      await expect(f.service.presign({ listing_id: f.ids.listing, content_type: "image/jpeg", size_bytes: 16, idempotency_key: randomUUID() })).rejects.toThrow("PHOTO_COUNT");
      const rows = await f.db.c.query('SELECT count(*)::int n FROM "ListingPhoto"', []);
      expect(rows.rows[0].n).toBe(15);
    } finally { await f.close(); }
  }, 60000);

  test("PUT-reuse-after-finalize: a second finalize of the same capability is refused (frozen)", async () => {
    const f = await photosFixture();
    try {
      const { pre } = await uploadAndFinalize(f);
      await expect(f.service.finalize({ listing_id: f.ids.listing, finalize_token: pre.finalize_token, idempotency_key: randomUUID() })).rejects.toThrow("PHOTO_OVERWRITE");
      const rows = await f.db.c.query('SELECT count(*)::int n FROM "ListingPhoto" WHERE finalized_at IS NOT NULL', []);
      expect(rows.rows[0].n).toBe(1);
    } finally { await f.close(); }
  });

  test("same-key finalize retry recovers only while the frozen final object matches", async () => {
    const f = await photosFixture();
    try {
      const bytes = jpeg(16);
      const pre = await f.service.presign({ listing_id: f.ids.listing, content_type: "image/jpeg", size_bytes: bytes.byteLength, idempotency_key: randomUUID() });
      await fetch(pre.upload_url, { method: "PUT", body: Buffer.from(bytes), headers: { "content-type": "image/jpeg" } });
      const request = { listing_id: f.ids.listing, finalize_token: pre.finalize_token, idempotency_key: "same-finalize" } as const;
      const first = await f.service.finalize(request);
      const retry = await f.service.finalize(request);
      expect(retry).toEqual(first);
      expect(f.store.keys()).toEqual([await storedKey(f, pre.photo_id)]);
    } finally { await f.close(); }
  });

  test("same-key recovery refuses a changed frozen object and cleans late staging without deleting final", async () => {
    const f = await photosFixture();
    try {
      const original = jpeg(16);
      const pre = await f.service.presign({ listing_id: f.ids.listing, content_type: "image/jpeg", size_bytes: original.byteLength, idempotency_key: randomUUID() });
      await fetch(pre.upload_url, { method: "PUT", body: Buffer.from(original), headers: { "content-type": "image/jpeg" } });
      const request = { listing_id: f.ids.listing, finalize_token: pre.finalize_token, idempotency_key: "frozen-mismatch" } as const;
      const done = await f.service.finalize(request);
      expect(done.photos[0]!.image_url).toBe(`/api/photos/${pre.photo_id}`);
      const finalKey = await storedKey(f, pre.photo_id);
      const stagingKey = uploadKey(pre.upload_url, f.s3.bucket);
      const replacement = jpeg(17);
      await fetch(pre.upload_url, { method: "PUT", body: Buffer.from(replacement), headers: { "content-type": "image/jpeg" } });
      const replacementEtag = `"${createHash("sha256").update(replacement).digest("hex")}"`;
      expect(f.store.promote(stagingKey, finalKey, replacementEtag, replacement.byteLength)).not.toBeNull();

      await expect(f.service.finalize(request)).rejects.toThrow("PHOTO_OVERWRITE");
      expect(f.store.keys()).not.toContain(stagingKey);
      expect(f.store.keys()).toContain(finalKey);
    } finally { await f.close(); }
  });

  test("sniff-then-commit race: provider conditional promotion refuses a swapped source", async () => {
    const f = await photosFixture();
    try {
      const pre = await f.service.presign({ listing_id: f.ids.listing, content_type: "image/jpeg", size_bytes: jpeg(16).byteLength, idempotency_key: randomUUID() });
      await fetch(pre.upload_url, { method: "PUT", body: Buffer.from(jpeg(16)), headers: { "content-type": "image/jpeg" } });
      const raceService = new PhotosService(
        f.runtime, { user_id: f.ids.seller, session_id: f.session }, f.key, f.s3,
        async (k) => {
          const res = await fetch(`${f.s3.endpoint}/${f.s3.bucket}/${k}`);
          if (!res.ok) return null;
          const bytes = new Uint8Array(await res.arrayBuffer());
          return { bytes, etag: res.headers.get("etag") ?? "", size: bytes.byteLength };
        },
        async () => null,
        async () => {},
      );
      await expect(raceService.finalize({ listing_id: f.ids.listing, finalize_token: pre.finalize_token, idempotency_key: randomUUID() })).rejects.toThrow("PHOTO_CONDITION_FAILED");
      const rows = await f.db.c.query('SELECT count(*)::int n FROM "ListingPhoto" WHERE finalized_at IS NOT NULL', []);
      expect(rows.rows[0].n).toBe(0);
    } finally { await f.close(); }
  });

  test("presign issued before close is refused after close, and the orphan object is deleted", async () => {
    const f = await photosFixture();
    try {
      const pre = await f.service.presign({ listing_id: f.ids.listing, content_type: "image/jpeg", size_bytes: jpeg(16).byteLength, idempotency_key: randomUUID() });
      await fetch(pre.upload_url, { method: "PUT", body: Buffer.from(jpeg(16)), headers: { "content-type": "image/jpeg" } });
      // Close the listing (revokes every outstanding capability).
      const listings = new ListingsService(f.runtime, { user_id: f.ids.seller, session_id: f.session }, f.key);
      await listings.close({ listing_id: f.ids.listing, expected_version: 0, idempotency_key: randomUUID() });
      await expect(f.service.finalize({ listing_id: f.ids.listing, finalize_token: pre.finalize_token, idempotency_key: randomUUID() })).rejects.toThrow("PREVIEW_EXPIRED");
      // Orphan control: the refused finalize deleted the uploaded object.
      const stagingKey = uploadKey(pre.upload_url, f.s3.bucket);
      expect(f.store.deletes()).toContain(stagingKey);
      expect(f.store.keys()).not.toContain(stagingKey);
      const rows = await f.db.c.query('SELECT upload_revoked_at FROM "ListingPhoto" WHERE id=$1', [pre.photo_id]);
      expect(rows.rows[0].upload_revoked_at).not.toBeNull();
    } finally { await f.close(); }
  });

  test("presign after close is refused (no new capability for a closed listing)", async () => {
    const f = await photosFixture();
    try {
      const listings = new ListingsService(f.runtime, { user_id: f.ids.seller, session_id: f.session }, f.key);
      await listings.close({ listing_id: f.ids.listing, expected_version: 0, idempotency_key: randomUUID() });
      await expect(f.service.presign({ listing_id: f.ids.listing, content_type: "image/jpeg", size_bytes: 16, idempotency_key: randomUUID() })).rejects.toThrow("NOT_FOUND");
    } finally { await f.close(); }
  });

  test("unverified seller is refused with no row created (verified-seller gate)", async () => {
    const f = await photosFixture();
    try {
      await f.db.c.query('ALTER TABLE "User" DISABLE TRIGGER guard_admit');
      await f.db.c.query('UPDATE "User" SET google_sub=NULL WHERE id=$1', [f.ids.seller]);
      await f.db.c.query('ALTER TABLE "User" ENABLE TRIGGER guard_admit');
      await expect(f.service.presign({ listing_id: f.ids.listing, content_type: "image/jpeg", size_bytes: 16, idempotency_key: randomUUID() })).rejects.toThrow("VERIFICATION_REQUIRED");
      const rows = await f.db.c.query('SELECT count(*)::int n FROM "ListingPhoto"', []);
      expect(rows.rows[0].n).toBe(0);
    } finally { await f.close(); }
  });

  test("buyer cannot presign or finalize the seller's listing (owner boundary)", async () => {
    const f = await photosFixture();
    try {
      await expect(f.buyerService.presign({ listing_id: f.ids.listing, content_type: "image/jpeg", size_bytes: 16, idempotency_key: randomUUID() })).rejects.toThrow("NOT_FOUND");
      const pre = await f.service.presign({ listing_id: f.ids.listing, content_type: "image/jpeg", size_bytes: 16, idempotency_key: randomUUID() });
      await expect(f.buyerService.finalize({ listing_id: f.ids.listing, finalize_token: pre.finalize_token, idempotency_key: randomUUID() })).rejects.toThrow("FORBIDDEN");
    } finally { await f.close(); }
  });

  test("a revoked session is denied (request auth boundary)", async () => {
    const f = await photosFixture();
    try {
      const bytes = jpeg(16);
      const pre = await f.service.presign({ listing_id: f.ids.listing, content_type: "image/jpeg", size_bytes: bytes.byteLength, idempotency_key: randomUUID() });
      await fetch(pre.upload_url, { method: "PUT", body: Buffer.from(bytes), headers: { "content-type": "image/jpeg" } });
      const finalized = { listing_id: f.ids.listing, finalize_token: pre.finalize_token, idempotency_key: "revoked-recovery" } as const;
      await f.service.finalize(finalized);
      await f.db.c.query('ALTER TABLE "Session" DISABLE TRIGGER guard_admit');
      await f.db.c.query('UPDATE "Session" SET revoked_at=now() WHERE id=$1', [f.session]);
      await f.db.c.query('ALTER TABLE "Session" ENABLE TRIGGER guard_admit');
      await expect(f.service.presign({ listing_id: f.ids.listing, content_type: "image/jpeg", size_bytes: 16, idempotency_key: randomUUID() })).rejects.toThrow("FORBIDDEN");
      await expect(f.service.finalize(finalized)).rejects.toThrow("FORBIDDEN");
    } finally { await f.close(); }
  });
});
