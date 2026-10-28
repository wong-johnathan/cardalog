import { describe, expect, test, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { photosFixture, jpeg, png } from "./fixture";
import { ListingsService } from "../../../src/server/listings/service";
import { PhotosService } from "../../../src/server/photos/service";

vi.mock("server-only", () => ({}));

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
      expect(done.photos[0]).toMatchObject({ object_key: pre.object_key, position: 0 });
      expect(done.photos[0]!.photo_id).toMatch(/^[0-9a-f-]{36}$/);
      expect(f.store.keys()).toContain(pre.object_key);
      // Frozen facts: ETag + exact byte size are bound at finalize.
      const rows = await f.db.c.query('SELECT position,label,object_key,etag,byte_size::bigint,finalized_at,upload_token_consumed_at FROM "ListingPhoto" WHERE listing_id=$1 ORDER BY position', [f.ids.listing]);
      expect(rows.rows).toHaveLength(1);
      expect(rows.rows[0].etag).toMatch(/^"[0-9a-f]{64}"$/);
      expect(rows.rows[0].byte_size).toBe("20");
      expect(rows.rows[0].finalized_at).not.toBeNull();
      expect(rows.rows[0].upload_token_consumed_at).not.toBeNull();
      // Owner read keeps the key; public read drops it.
      const seller = new ListingsService(f.runtime, { user_id: f.ids.seller, session_id: f.session }, f.key);
      const read = await seller.readSeller(f.ids.listing);
      expect(read.photos).toHaveLength(1);
      expect(read.photos[0]!.object_key).toBe(pre.object_key);
      const pub = await seller.readPublic(f.ids.listing);
      expect(pub.photos[0]).not.toHaveProperty("object_key");
      expect(pub.photos[0]).toMatchObject({ position: 0, photo_id: done.photos[0]!.photo_id });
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

  test("sniff-then-commit race: an object swapped between sniff and commit is refused", async () => {
    const f = await photosFixture();
    try {
      const pre = await f.service.presign({ listing_id: f.ids.listing, content_type: "image/jpeg", size_bytes: jpeg(16).byteLength, idempotency_key: randomUUID() });
      await fetch(pre.upload_url, { method: "PUT", body: Buffer.from(jpeg(16)), headers: { "content-type": "image/jpeg" } });
      let calls = 0;
      const raceService = new PhotosService(
        f.runtime, { user_id: f.ids.seller, session_id: f.session }, f.key, f.s3,
        async (k) => {
          calls += 1;
          const res = await fetch(`${f.s3.endpoint}/${f.s3.bucket}/${k}`);
          if (!res.ok) return null;
          const bytes = new Uint8Array(await res.arrayBuffer());
          // The guarded re-read inside finalize sees a DIFFERENT object (ETag+size).
          if (calls === 2) return { bytes: png(16), etag: `"evil"`, size: png(16).byteLength };
          return { bytes, etag: res.headers.get("etag") ?? "", size: bytes.byteLength };
        },
        async () => {},
      );
      await expect(raceService.finalize({ listing_id: f.ids.listing, finalize_token: pre.finalize_token, idempotency_key: randomUUID() })).rejects.toThrow("PHOTO_MIME");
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
      expect(f.store.deletes()).toContain(pre.object_key);
      expect(f.store.keys()).not.toContain(pre.object_key);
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
      await expect(f.service.presign({ listing_id: f.ids.listing, content_type: "image/jpeg", size_bytes: 16, idempotency_key: randomUUID() })).rejects.toMatchObject({ code: "VERIFICATION_REQUIRED" });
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
      await f.db.c.query('ALTER TABLE "Session" DISABLE TRIGGER guard_admit');
      await f.db.c.query('UPDATE "Session" SET revoked_at=now() WHERE id=$1', [f.session]);
      await f.db.c.query('ALTER TABLE "Session" ENABLE TRIGGER guard_admit');
      await expect(f.service.presign({ listing_id: f.ids.listing, content_type: "image/jpeg", size_bytes: 16, idempotency_key: randomUUID() })).rejects.toThrow("FORBIDDEN");
    } finally { await f.close(); }
  });
});
