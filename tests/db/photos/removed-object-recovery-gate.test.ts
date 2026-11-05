import { randomUUID } from "node:crypto";
import { expect, test, vi } from "vitest";
import { z } from "zod";
import { photosFixture, jpeg } from "./fixture";
import { executeGuarded } from "../../../src/server/transactions/kernel";

vi.mock("server-only", () => ({}));

// Characterization of the existing post025 recovery port, not save acceptance.
// Simulate death after a committed removal, before any storage DELETE can run.
test("removed finalized bytes are not rediscovered by the existing bounded photo sweeper", async () => {
  const f = await photosFixture();
  try {
    const [login] = await f.runtime.$queryRawUnsafe<{ restricted: boolean }[]>('SELECT current_user=session_user AND NOT r.rolsuper AND NOT r.rolbypassrls AS restricted FROM pg_roles r WHERE rolname=current_user');
    expect(login!.restricted).toBe(true);
    const presign = await f.service.presign({ listing_id: f.ids.listing, content_type: "image/jpeg", size_bytes: jpeg().length, idempotency_key: randomUUID() });
    const upload = await fetch(presign.upload_url, { method: "PUT", headers: { "content-type": "image/jpeg" }, body: Buffer.from(jpeg()) });
    expect(upload.status).toBe(200);
    await f.service.finalize({ listing_id: f.ids.listing, finalize_token: presign.finalize_token, idempotency_key: randomUUID() });
    const [photo] = (await f.db.c.query('SELECT id,object_key FROM "ListingPhoto" WHERE id=$1', [presign.photo_id])).rows;
    expect(f.store.bytes(photo.object_key)).toBeDefined();
    // Exercise the historical raw-delete path directly. The accepted save seam
    // no longer uses this path after 027; retaining the characterization proves
    // why the closed enqueue+delete entry is mandatory.
    await f.db.c.query(`GRANT DELETE ON "ListingPhoto" TO "${f.role}"`);
    const result = await executeGuarded(f.runtime, {
      command: "ListingPhotosSave.v1", schema: z.strictObject({}),
      identity: { kind: "USER", user_id: f.ids.seller, session_id: f.session },
      discover: async () => ({ kind: "OWNER", owner: f.ids.seller, variant: f.ids.variant, listing_ids: [f.ids.listing], reservation_ids: [], lot_ids: [] }),
      authorize: async () => {}, validateNew: async () => {},
      mutate: async (tx) => {
        await tx.$executeRawUnsafe('DELETE FROM "ListingPhoto" WHERE id=$1::uuid', photo.id);
        await tx.$executeRawUnsafe('UPDATE "StockVersion" SET version=version+1 WHERE user_id=$1::uuid AND variant_id=$2::uuid', f.ids.seller, f.ids.variant);
        const [listing] = await tx.$queryRawUnsafe<{ version: number }[]>('UPDATE "Listing" SET version=version+1 WHERE id=$1::uuid RETURNING version', f.ids.listing);
        return { resource_kind: "Listing", resource_id: f.ids.listing, result_version: listing!.version, outcome: "ACCEPTED" };
      },
      project: async () => ({}),
    }, randomUUID(), {});
    expect(result.accepted.result_version).toBe(1);
    expect((await f.db.c.query('SELECT count(*)::int n FROM "ListingPhoto" WHERE id=$1', [photo.id])).rows[0].n).toBe(0);
    expect((await f.db.c.query('SELECT count(*)::int n FROM "PhysicalCleanupQueue"')).rows[0].n).toBe(0);
    //025's queue belongs to deletion orchestration, not the LISTING recipe.
    // A new queue writer/grant/routine is not included in the F3 allocation.
    await expect(f.runtime.$executeRawUnsafe('INSERT INTO "PhysicalCleanupQueue" DEFAULT VALUES')).rejects.toThrow('permission denied');
    // Existing service is stateless: this sweep has no saved removal list.
    const sweep = await f.service.sweepStaging(100);
    expect(sweep).toEqual({ inspected: 0, deleted: 0 });
    expect(f.store.bytes(photo.object_key)).toBeDefined();
    expect(f.store.deletes()).not.toContain(photo.object_key);
    console.info("F3_REMOVAL_RECOVERY_GATE", JSON.stringify({ committed: true, photo_rows: 0, cleanup_queue_rows: 0, sweep_inspected: sweep.inspected, orphan_final_bytes_remain: true }));
  } finally { await f.close(); }
});
