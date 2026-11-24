import { randomUUID } from "node:crypto";
import { expect, test, vi } from "vitest";
import { z } from "zod";
import { PgRetentionRepository } from "../../../src/server/lifecycle/projection";
import { executeGuarded } from "../../../src/server/transactions/kernel";
import { photosFixture } from "./fixture";

vi.mock("server-only", () => ({}));

test("opaque object cleanup authorization requires the exact live claim and no extant photo", async () => {
  const photoId = randomUUID();
  const f = await photosFixture({ seed: async (c, listing) => {
    await c.query(`INSERT INTO "ListingPhoto"(id,listing_id,object_key,position,label,etag,byte_size,finalized_at)
      VALUES($1,$2,$3,0,'retire','fixture-etag',4,'2026-01-01')`, [photoId, listing.listing, `fixture-final-${photoId}`]);
  } });
  try {
    await f.db.c.query(`INSERT INTO "${f.db.schema}_guard".command VALUES($1,'RetentionSweep.v1','SUBJECT_EFFECT',1)`, [f.role]);
    await f.db.c.query(`GRANT EXECUTE ON FUNCTION retention_claim_cleanup_v1(integer),retention_finish_cleanup_v1(uuid,uuid,bigint,boolean,text),retention_finish_object_cleanup_verified_v1(uuid,uuid,bigint),retention_authorize_object_cleanup_v1(uuid,uuid,bigint) TO "${f.role}"`);
    await f.service.save(f.ids.listing, { expected_version: 0, photos: [], idempotency_key: randomUUID() });
    const retention = new PgRetentionRepository(f.pool);
    const [claim] = await retention.claimCleanup(1);
    expect(claim).toMatchObject({ kind: "OBJECT", opaque_ref: photoId, attempts: 1 });

    await expect(retention.authorizeObjectCleanup({ ...claim!, fence: String(BigInt(claim!.fence) + 1n) })).rejects.toThrow();
    await expect(retention.authorizeObjectCleanup({ ...claim!, run_id: randomUUID() })).rejects.toThrow();

    await f.db.c.query('ALTER TABLE "PhysicalCleanupQueue" DISABLE TRIGGER guard_admit');
    await f.db.c.query('UPDATE "PhysicalCleanupQueue" SET opaque_ref=$1 WHERE id=$2', ["malformed", claim!.id]);
    await f.db.c.query('ALTER TABLE "PhysicalCleanupQueue" ENABLE TRIGGER guard_admit');
    await expect(retention.authorizeObjectCleanup(claim!)).rejects.toThrow();
    await f.db.c.query('ALTER TABLE "PhysicalCleanupQueue" DISABLE TRIGGER guard_admit');
    await f.db.c.query('UPDATE "PhysicalCleanupQueue" SET opaque_ref=$1 WHERE id=$2', [photoId, claim!.id]);
    await f.db.c.query('ALTER TABLE "PhysicalCleanupQueue" ENABLE TRIGGER guard_admit');

    await f.db.c.query('ALTER TABLE "ListingPhoto" DISABLE TRIGGER guard_admit');
    await f.db.c.query(`INSERT INTO "ListingPhoto"(id,listing_id,object_key,position,label,etag,byte_size,finalized_at)
      VALUES($1,$2,$3,0,'resurrected','fixture-etag',4,'2026-01-01')`, [photoId, f.ids.listing, `resurrected-${photoId}`]);
    await f.db.c.query('ALTER TABLE "ListingPhoto" ENABLE TRIGGER guard_admit');
    await expect(retention.authorizeObjectCleanup(claim!)).rejects.toThrow();
    await f.db.c.query('ALTER TABLE "ListingPhoto" DISABLE TRIGGER guard_admit');
    await f.db.c.query('DELETE FROM "ListingPhoto" WHERE id=$1', [photoId]);
    await f.db.c.query('ALTER TABLE "ListingPhoto" ENABLE TRIGGER guard_admit');

    await f.db.c.query('ALTER TABLE "PhysicalCleanupQueue" DISABLE TRIGGER guard_admit');
    await f.db.c.query("UPDATE \"PhysicalCleanupQueue\" SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1", [claim!.id]);
    await f.db.c.query('ALTER TABLE "PhysicalCleanupQueue" ENABLE TRIGGER guard_admit');
    await expect(retention.authorizeObjectCleanup(claim!)).rejects.toThrow();
    await f.db.c.query('ALTER TABLE "PhysicalCleanupQueue" DISABLE TRIGGER guard_admit');
    await f.db.c.query("UPDATE \"PhysicalCleanupQueue\" SET lease_until=clock_timestamp()+interval '1 minute' WHERE id=$1", [claim!.id]);
    await f.db.c.query('ALTER TABLE "PhysicalCleanupQueue" ENABLE TRIGGER guard_admit');

    expect(await retention.authorizeObjectCleanup(claim!)).toBe(photoId);
  } finally { await f.close(); }
});

test("closed removal entry rejects malformed, duplicate, oversized, pending and cross-listing sets with zero effects", async () => {
  const photoId = randomUUID();
  const pendingPhoto = randomUUID();
  const foreignListing = randomUUID();
  const foreignPhoto = randomUUID();
  const f = await photosFixture({ seed: async (c, listing) => {
    await c.query(`INSERT INTO "ListingPhoto"(id,listing_id,object_key,position,label,etag,byte_size,finalized_at)
      VALUES($1,$2,$3,0,'retire','fixture-etag',4,'2026-01-01')`, [photoId, listing.listing, `fixture-final-${photoId}`]);
    await c.query(`INSERT INTO "ListingPhoto"(id,listing_id,object_key,position,label,upload_token_hash,upload_token_expires_at)
      VALUES($1,$2,$3,1,'pending','fixture-hash',clock_timestamp()+interval '1 hour')`, [pendingPhoto, listing.listing, `fixture-staging-${pendingPhoto}`]);
    await c.query(`INSERT INTO "Listing"(id,seller_id,variant_id,condition,quantity,unit_price_cents,status)
      VALUES($1,$2,$3,'NM',1,100,'ACTIVE')`, [foreignListing, listing.seller, listing.variant]);
    await c.query(`INSERT INTO "ListingPhoto"(id,listing_id,object_key,position,label,etag,byte_size,finalized_at)
      VALUES($1,$2,$3,0,'foreign','fixture-etag',4,'2026-01-01')`, [foreignPhoto, foreignListing, `fixture-final-${foreignPhoto}`]);
  } });
  try {
    const invoke = (ids: (string | null)[]) => executeGuarded(f.runtime, {
      command: "ListingPhotosSave.v1",
      schema: z.strictObject({ ids: z.array(z.string().nullable()) }),
      identity: { kind: "USER" as const, user_id: f.ids.seller, session_id: f.session },
      discover: async () => ({ kind: "OWNER" as const, owner: f.ids.seller, variant: f.ids.variant, listing_ids: [f.ids.listing], reservation_ids: [], lot_ids: [] }),
      authorize: async () => {}, validateNew: async () => {},
      mutate: async (tx) => {
        await tx.$queryRawUnsafe('SELECT listing_photo_remove_enqueue_v1($1::uuid,$2::uuid[])', f.ids.listing, ids);
        return { resource_kind: "Listing", resource_id: f.ids.listing, result_version: 1, outcome: "ACCEPTED" };
      },
      project: async () => ({}),
    }, randomUUID(), { ids });
    for (const ids of [
      [photoId, photoId],
      [null],
      Array.from({ length: 16 }, () => randomUUID()),
      [randomUUID()],
      [pendingPhoto],
      [foreignPhoto],
    ]) await expect(invoke(ids)).rejects.toThrow();
    expect((await f.db.c.query('SELECT id FROM "ListingPhoto" WHERE id=$1', [photoId])).rowCount).toBe(1);
    expect((await f.db.c.query('SELECT count(*)::int n FROM "PhysicalCleanupQueue"')).rows[0].n).toBe(0);
    expect((await f.db.c.query(`SELECT count(*)::int n FROM "MutationReceipt" WHERE command='ListingPhotosSave.v1'`)).rows[0].n).toBe(0);
    expect((await f.db.c.query('SELECT id FROM "ListingPhoto" WHERE id=$1', [foreignPhoto])).rowCount).toBe(1);
    expect((await f.db.c.query('SELECT id,finalized_at FROM "ListingPhoto" WHERE id=$1', [pendingPhoto])).rows)
      .toEqual([{ id: pendingPhoto, finalized_at: null }]);
  } finally { await f.close(); }
});

test("removal entry rejects wrong command, revision, phase, active guard and arbitrary listing contexts", async () => {
  const photoId = randomUUID();
  const foreignListing = randomUUID();
  const foreignPhoto = randomUUID();
  const f = await photosFixture({ seed: async (c, ids) => {
    await c.query(`INSERT INTO "ListingPhoto"(id,listing_id,object_key,position,label,etag,byte_size,finalized_at)
      VALUES($1,$2,$3,0,'context','fixture-etag',4,'2026-01-01')`, [photoId, ids.listing, `fixture-final-${photoId}`]);
    await c.query(`INSERT INTO "Listing"(id,seller_id,variant_id,condition,quantity,unit_price_cents,status)
      VALUES($1,$2,$3,'NM',1,100,'ACTIVE')`, [foreignListing, ids.seller, ids.variant]);
    await c.query(`INSERT INTO "ListingPhoto"(id,listing_id,object_key,position,label,etag,byte_size,finalized_at)
      VALUES($1,$2,$3,0,'foreign','fixture-etag',4,'2026-01-01')`, [foreignPhoto, foreignListing, `fixture-final-${foreignPhoto}`]);
  } });
  try {
    const guard = `"${f.db.schema}_guard"`;
    await f.db.c.query(`GRANT UPDATE ON ${guard}.context,${guard}.command TO "${f.role}"`);
    await f.db.c.query(`GRANT INSERT ON ${guard}.deletion_context TO "${f.role}"`);
    await expect(f.pool.query('SELECT listing_photo_remove_enqueue_v1($1::uuid,$2::uuid[])', [f.ids.listing, [photoId]])).rejects.toThrow();

    const invoke = (mode: "COMMAND" | "REVISION" | "PHASE" | "GUARD" | "ARBITRARY") => executeGuarded(f.runtime, {
      command: "ListingPhotosSave.v1",
      schema: z.strictObject({ mode: z.enum(["COMMAND", "REVISION", "PHASE", "GUARD", "ARBITRARY"]) }),
      identity: { kind: "USER" as const, user_id: f.ids.seller, session_id: f.session },
      discover: async () => ({ kind: "OWNER" as const, owner: f.ids.seller, variant: f.ids.variant, listing_ids: [f.ids.listing], reservation_ids: [], lot_ids: [] }),
      authorize: async () => {}, validateNew: async () => {},
      mutate: async (tx) => {
        if (mode === "COMMAND") await tx.$executeRawUnsafe(`UPDATE ${guard}.context SET command='ListingPhotoFinalize.v1' WHERE xid=pg_current_xact_id()`);
        if (mode === "REVISION") await tx.$executeRawUnsafe(`UPDATE ${guard}.command SET revision=2 WHERE login=session_user AND command='ListingPhotosSave.v1'`);
        if (mode === "PHASE") await tx.$executeRawUnsafe(`UPDATE ${guard}.context SET phase='SEALED' WHERE xid=pg_current_xact_id()`);
        if (mode === "GUARD") await tx.$executeRawUnsafe(`INSERT INTO ${guard}.deletion_context(xid,backend,login,subject_id,fence,phase)
          VALUES(pg_current_xact_id(),pg_backend_pid(),session_user,$1::uuid,0,'PHOTO_OBJECT_RETIRE')`, f.ids.seller);
        await tx.$queryRawUnsafe('SELECT listing_photo_remove_enqueue_v1($1::uuid,$2::uuid[])',
          mode === "ARBITRARY" ? foreignListing : f.ids.listing, [mode === "ARBITRARY" ? foreignPhoto : photoId]);
        return { resource_kind: "Listing", resource_id: f.ids.listing, result_version: 1, outcome: "ACCEPTED" };
      },
      project: async () => ({}),
    }, randomUUID(), { mode });

    for (const mode of ["COMMAND", "REVISION", "PHASE", "GUARD", "ARBITRARY"] as const) await expect(invoke(mode)).rejects.toThrow();
    expect((await f.db.c.query('SELECT id,listing_id,finalized_at FROM "ListingPhoto" WHERE id=ANY($1::uuid[]) ORDER BY id', [[photoId, foreignPhoto]])).rowCount).toBe(2);
    expect((await f.db.c.query('SELECT count(*)::int n FROM "PhysicalCleanupQueue"')).rows[0].n).toBe(0);
    expect((await f.db.c.query(`SELECT count(*)::int n FROM "MutationReceipt" WHERE command='ListingPhotosSave.v1'`)).rows[0].n).toBe(0);
    expect((await f.db.c.query(`SELECT revision FROM ${guard}.command WHERE login=$1 AND command='ListingPhotosSave.v1'`, [f.role])).rows)
      .toEqual([{ revision: 1 }]);
  } finally { await f.close(); }
}, 30000);
