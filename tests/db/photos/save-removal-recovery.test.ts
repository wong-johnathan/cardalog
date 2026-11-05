import { randomUUID } from "node:crypto";
import { expect, test, vi } from "vitest";
import { jpeg, photosFixture } from "./fixture";

vi.mock("server-only", () => ({}));

async function finalized(f: Awaited<ReturnType<typeof photosFixture>>, label: string) {
  const bytes = jpeg(8);
  const pre = await f.service.presign({ listing_id: f.ids.listing, content_type: "image/jpeg", size_bytes: bytes.byteLength, label, idempotency_key: randomUUID() });
  expect((await fetch(pre.upload_url, { method: "PUT", body: Buffer.from(bytes), headers: { "content-type": "image/jpeg" } })).status).toBe(200);
  await f.service.finalize({ listing_id: f.ids.listing, finalize_token: pre.finalize_token, idempotency_key: randomUUID() });
  return pre.photo_id;
}

test("027 save atomically persists opaque cleanup intent before finalized photo removal", async () => {
  const f = await photosFixture();
  try {
    const first = await finalized(f, "first");
    const removed = await finalized(f, "removed");
    const saved = await f.service.save(f.ids.listing, {
      expected_version: 0, photos: [{ photo_id: first, label: "relabeled" }], idempotency_key: "save-remove",
    });
    expect(saved).toMatchObject({ listing_id: f.ids.listing, version: 1, photos: [{ photo_id: first, position: 0, label: "relabeled" }] });
    expect((await f.db.c.query('SELECT id FROM "ListingPhoto" WHERE id=$1', [removed])).rowCount).toBe(0);
    expect((await f.db.c.query('SELECT kind,opaque_ref,state FROM "PhysicalCleanupQueue" WHERE opaque_ref=$1', [removed])).rows)
      .toEqual([{ kind: "OBJECT", opaque_ref: removed, state: "PENDING" }]);
    const retry = await f.service.save(f.ids.listing, {
      expected_version: 0, photos: [{ photo_id: first, label: "relabeled" }], idempotency_key: "save-remove",
    });
    expect(retry).toEqual(saved);
    expect((await f.db.c.query('SELECT count(*)::int n FROM "PhysicalCleanupQueue" WHERE opaque_ref=$1', [removed])).rows[0].n).toBe(1);
  } finally { await f.close(); }
});

test("saved removal compacts retained positions and relabels without identity replacement", async () => {
  const f = await photosFixture();
  try {
    const removed = await finalized(f, "removed");
    const retained = await finalized(f, "retained");
    const result = await f.service.save(f.ids.listing, {
      expected_version: 0, photos: [{ photo_id: retained, label: "compacted" }], idempotency_key: "save-compact",
    });
    expect(result.photos).toEqual([{ photo_id: retained, image_url: `/api/photos/${retained}`, position: 0, label: "compacted" }]);
    expect((await f.db.c.query('SELECT id,position,label FROM "ListingPhoto" WHERE listing_id=$1', [f.ids.listing])).rows)
      .toEqual([{ id: retained, position: 0, label: "compacted" }]);
    expect((await f.db.c.query('SELECT opaque_ref FROM "PhysicalCleanupQueue" WHERE kind=\'OBJECT\'')).rows).toEqual([{ opaque_ref: removed }]);
  } finally { await f.close(); }
});
