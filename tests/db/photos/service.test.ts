import { describe, expect, test, vi } from "vitest";
import { photosFixture, jpeg, png } from "./fixture";
import { ListingsService } from "../../../src/server/listings/service";

vi.mock("server-only", () => ({}));

// B5 photos: real SigV4 presigned PUT into a disposable S3-compatible store,
// server-side MIME/size verification on finalize, owner/key/position scoping,
// count limit, and persisted order/labels across a reload.
describe("B5 photos service (ListingPhoto via LISTING recipe)", () => {
  async function uploadAndFinalize(
    f: Awaited<ReturnType<typeof photosFixture>>,
    position: number, contentType: "image/jpeg" | "image/png" | "image/webp" = "image/jpeg",
    bytes: Uint8Array = jpeg(16), idempotencyKey = `k-${position}`,
  ) {
    const pre = await f.service.presign({
      listing_id: f.ids.listing, content_type: contentType, size_bytes: bytes.byteLength, position, label: `photo-${position}`,
    });
    const put = await fetch(pre.upload_url, { method: "PUT", body: Buffer.from(bytes), headers: { "content-type": contentType } });
    expect(put.status).toBe(200);
    const done = await f.service.finalize({ listing_id: f.ids.listing, finalize_token: pre.finalize_token, idempotency_key: idempotencyKey });
    return { pre, done };
  }

  test("presign -> real upload -> finalize persists the photo and survives reload", async () => {
    const f = await photosFixture();
    try {
      const { pre, done } = await uploadAndFinalize(f, 0);
      expect(done.photos).toHaveLength(1);
      // The presign returns a client correlation id for the upload; the persisted
      // photo id is allocated at commit (receipt id), so correlate on the signed
      // object_key/position/label rather than photo_id equality.
      expect(done.photos[0]).toMatchObject({ object_key: pre.object_key, position: 0, label: "photo-0" });
      expect(done.photos[0]!.photo_id).toMatch(/^[0-9a-f-]{36}$/);
      // The presigned key was actually written to the disposable store.
      expect(f.store.keys()).toContain(pre.object_key);
      // Persisted row, server-owned order/label, survives a reload projection.
      const rows = await f.db.c.query('SELECT position,label,object_key FROM "ListingPhoto" WHERE listing_id=$1 ORDER BY position', [f.ids.listing]);
      expect(rows.rows).toEqual([{ position: 0, label: "photo-0", object_key: pre.object_key }]);
      const seller = new ListingsService(f.runtime, { user_id: f.ids.seller, session_id: f.session }, f.key);
      const read = await seller.readSeller(f.ids.listing);
      expect(read.photos).toHaveLength(1);
      expect(read.photos[0]!.position).toBe(0);
      const pub = await seller.readPublic(f.ids.listing);
      expect(pub.photos[0]!.label).toBe("photo-0");
    } finally { await f.close(); }
  });

  test("rejects invalid content: server-side MIME sniff, not the client claim", async () => {
    const f = await photosFixture();
    try {
      // Presign claims JPEG, but the uploaded bytes are PNG magic.
      await expect(uploadAndFinalize(f, 0, "image/jpeg", png(16))).rejects.toThrow("PHOTO_MIME");
      const rows = await f.db.c.query('SELECT count(*)::int n FROM "ListingPhoto"', []);
      expect(rows.rows[0].n).toBe(0);
    } finally { await f.close(); }
  });

  test("rejects a size mismatch (uploaded bytes differ from the signed size)", async () => {
    const f = await photosFixture();
    try {
      const pre = await f.service.presign({ listing_id: f.ids.listing, content_type: "image/jpeg", size_bytes: 10, position: 1 });
      const put = await fetch(pre.upload_url, { method: "PUT", body: Buffer.from(jpeg(16)), headers: { "content-type": "image/jpeg" } });
      expect(put.status).toBe(200);
      await expect(f.service.finalize({ listing_id: f.ids.listing, finalize_token: pre.finalize_token, idempotency_key: "size" })).rejects.toThrow("PHOTO_SIZE");
    } finally { await f.close(); }
  });

  test("rejects a presign above 5 MiB and a 16th photo (count)", async () => {
    const f = await photosFixture();
    try {
      await expect(f.service.presign({ listing_id: f.ids.listing, content_type: "image/jpeg", size_bytes: 5 * 1024 * 1024 + 1, position: 0 })).rejects.toThrow();
      for (let position = 0; position < 15; position++) await uploadAndFinalize(f, position, "image/jpeg", jpeg(16), `count-${position}`);
      await expect(f.service.presign({ listing_id: f.ids.listing, content_type: "image/jpeg", size_bytes: 16, position: 0 })).rejects.toThrow("PHOTO_COUNT");
      const rows = await f.db.c.query('SELECT count(*)::int n FROM "ListingPhoto"', []);
      expect(rows.rows[0].n).toBe(15);
    } finally { await f.close(); }
  }, 60000);

  test("rejects a duplicate position (overwrite boundary)", async () => {
    const f = await photosFixture();
    try {
      await uploadAndFinalize(f, 0);
      await expect(uploadAndFinalize(f, 0, "image/jpeg", jpeg(16), "dup-0")).rejects.toThrow("PHOTO_OVERWRITE");
      const rows = await f.db.c.query('SELECT count(*)::int n FROM "ListingPhoto"', []);
      expect(rows.rows[0].n).toBe(1);
    } finally { await f.close(); }
  });

  test("buyer cannot presign or finalize the seller's listing (owner boundary)", async () => {
    const f = await photosFixture();
    try {
      await expect(f.buyerService.presign({ listing_id: f.ids.listing, content_type: "image/jpeg", size_bytes: 16, position: 0 })).rejects.toThrow("NOT_FOUND");
      // A valid seller token cannot be finalized by the buyer.
      const pre = await f.service.presign({ listing_id: f.ids.listing, content_type: "image/jpeg", size_bytes: 16, position: 0 });
      await expect(f.buyerService.finalize({ listing_id: f.ids.listing, finalize_token: pre.finalize_token, idempotency_key: "steal" })).rejects.toThrow("FORBIDDEN");
    } finally { await f.close(); }
  });

  test("a revoked session is denied (request auth boundary)", async () => {
    const f = await photosFixture();
    try {
      await f.db.c.query('ALTER TABLE "Session" DISABLE TRIGGER guard_admit');
      await f.db.c.query('UPDATE "Session" SET revoked_at=now() WHERE id=$1', [f.session]);
      await f.db.c.query('ALTER TABLE "Session" ENABLE TRIGGER guard_admit');
      await expect(f.service.presign({ listing_id: f.ids.listing, content_type: "image/jpeg", size_bytes: 16, position: 0 })).rejects.toThrow("FORBIDDEN");
    } finally { await f.close(); }
  });
});
