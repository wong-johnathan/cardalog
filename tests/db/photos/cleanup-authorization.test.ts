import { randomUUID } from "node:crypto";
import { expect, test, vi } from "vitest";
import { PgRetentionRepository } from "../../../src/server/lifecycle/projection";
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
    await f.db.c.query(`GRANT EXECUTE ON FUNCTION retention_claim_cleanup_v1(integer),retention_finish_cleanup_v1(uuid,uuid,bigint,boolean,text),retention_authorize_object_cleanup_v1(uuid,uuid,bigint) TO "${f.role}"`);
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