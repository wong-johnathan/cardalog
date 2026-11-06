import { randomUUID } from "node:crypto";
import { expect, test, vi } from "vitest";
import { jpeg, photosFixture } from "./fixture";

vi.mock("server-only", () => ({}));

async function finalized(f: Awaited<ReturnType<typeof photosFixture>>) {
  const bytes = jpeg(8);
  const presigned = await f.service.presign({
    listing_id: f.ids.listing,
    content_type: "image/jpeg",
    size_bytes: bytes.byteLength,
    label: "rollback",
    idempotency_key: randomUUID(),
  });
  expect((await fetch(presigned.upload_url, {
    method: "PUT",
    body: Buffer.from(bytes),
    headers: { "content-type": "image/jpeg" },
  })).status).toBe(200);
  await f.service.finalize({
    listing_id: f.ids.listing,
    finalize_token: presigned.finalize_token,
    idempotency_key: randomUUID(),
  });
  const [row] = (await f.db.c.query<{ object_key: string }>('SELECT object_key FROM "ListingPhoto" WHERE id=$1', [presigned.photo_id])).rows;
  return { id: presigned.photo_id, key: row!.object_key, bytes };
}

async function installFault(f: Awaited<ReturnType<typeof photosFixture>>, table: string, timing: "BEFORE" | "AFTER", operation: "INSERT" | "UPDATE" | "DELETE") {
  await f.db.c.query(`CREATE OR REPLACE FUNCTION f3_photo_fault_v1() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='F3_INJECTED_FAULT'; END $$`);
  await f.db.c.query(`CREATE TRIGGER f3_photo_fault ${timing} ${operation} ON "${table.replaceAll('"', '""')}"
    FOR EACH ROW EXECUTE FUNCTION f3_photo_fault_v1()`);
}

async function removeFault(f: Awaited<ReturnType<typeof photosFixture>>, table: string) {
  await f.db.c.query(`DROP TRIGGER f3_photo_fault ON "${table.replaceAll('"', '""')}"`);
}

test("save fault windows roll back queue, delete, CAS and receipt without deleting bytes", async () => {
  const f = await photosFixture();
  try {
    const photo = await finalized(f);
    const retained = await finalized(f);
    const assertUnchanged = async () => {
      expect((await f.db.c.query('SELECT id,position,label FROM "ListingPhoto" WHERE id=ANY($1::uuid[]) ORDER BY position', [[photo.id, retained.id]])).rows)
        .toEqual([{ id: photo.id, position: 0, label: "rollback" }, { id: retained.id, position: 1, label: "rollback" }]);
      expect((await f.db.c.query('SELECT version FROM "Listing" WHERE id=$1', [f.ids.listing])).rows).toEqual([{ version: 0 }]);
      expect((await f.db.c.query('SELECT count(*)::int n FROM "PhysicalCleanupQueue"')).rows[0].n).toBe(0);
      expect((await f.db.c.query(`SELECT count(*)::int n FROM "MutationReceipt" WHERE command='ListingPhotosSave.v1'`)).rows[0].n).toBe(0);
      expect(f.store.bytes(photo.key)).toEqual(Buffer.from(photo.bytes));
      expect(f.store.deletes()).not.toContain(photo.key);
    };

    for (const fault of [
      { table: "PhysicalCleanupQueue", timing: "BEFORE", operation: "INSERT" },
      { table: "PhysicalCleanupQueue", timing: "AFTER", operation: "INSERT" },
      { table: "ListingPhoto", timing: "BEFORE", operation: "DELETE" },
      { table: "ListingPhoto", timing: "AFTER", operation: "DELETE" },
      { table: "ListingPhoto", timing: "BEFORE", operation: "UPDATE" },
      { table: "ListingPhoto", timing: "AFTER", operation: "UPDATE" },
      { table: "Listing", timing: "BEFORE", operation: "UPDATE" },
      { table: "Listing", timing: "AFTER", operation: "UPDATE" },
      { table: "MutationReceipt", timing: "BEFORE", operation: "INSERT" },
      { table: "MutationReceipt", timing: "AFTER", operation: "INSERT" },
    ] as const) {
      await installFault(f, fault.table, fault.timing, fault.operation);
      await expect(f.service.save(f.ids.listing, {
        expected_version: 0,
        photos: [{ photo_id: retained.id, label: "retained-updated" }],
        idempotency_key: randomUUID(),
      })).rejects.toThrow("F3_INJECTED_FAULT");
      await removeFault(f, fault.table);
      await assertUnchanged();
    }

    const committed = await f.service.save(f.ids.listing, {
      expected_version: 0,
      photos: [{ photo_id: retained.id, label: "retained-updated" }],
      idempotency_key: randomUUID(),
    });
    expect(committed).toMatchObject({ version: 1, photos: [{ photo_id: retained.id, position: 0, label: "retained-updated" }] });
    expect((await f.db.c.query('SELECT opaque_ref,state FROM "PhysicalCleanupQueue"')).rows)
      .toEqual([{ opaque_ref: photo.id, state: "PENDING" }]);
    expect(f.store.bytes(photo.key)).toEqual(Buffer.from(photo.bytes));
    expect(f.store.deletes()).not.toContain(photo.key);
  } finally { await f.close(); }
});
