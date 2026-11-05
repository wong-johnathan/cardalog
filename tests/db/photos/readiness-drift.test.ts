import { expect, test, vi } from "vitest";
import { photosFixture } from "./fixture";
import { provisionGuardOwner } from "../../../prisma/provision-guard-owner";

vi.mock("server-only", () => ({}));

test("guard readiness rejects wrong photo-position timing and an extra immediate unique index", async () => {
  const f = await photosFixture();
  try {
    await f.db.c.query('ALTER TABLE "ListingPhoto" DROP CONSTRAINT "ListingPhoto_listing_id_position_key"');
    await f.db.c.query('ALTER TABLE "ListingPhoto" ADD CONSTRAINT "ListingPhoto_listing_id_position_key" UNIQUE(listing_id,position)');
    await expect(provisionGuardOwner(f.db.c, f.db.schema, f.guard)).rejects.toThrow("GUARD_PHOTO_SCHEMA_DRIFT");
    await f.db.c.query('ALTER TABLE "ListingPhoto" DROP CONSTRAINT "ListingPhoto_listing_id_position_key"');
    await f.db.c.query('ALTER TABLE "ListingPhoto" ADD CONSTRAINT "ListingPhoto_listing_id_position_key" UNIQUE(listing_id,position) DEFERRABLE INITIALLY IMMEDIATE');

    await f.db.c.query('CREATE UNIQUE INDEX listingphoto_position_immediate_probe ON "ListingPhoto"(listing_id,position)');
    await expect(provisionGuardOwner(f.db.c, f.db.schema, f.guard)).rejects.toThrow("GUARD_PHOTO_SCHEMA_DRIFT");
    await f.db.c.query('DROP INDEX listingphoto_position_immediate_probe');
  } finally { await f.close(); }
});

test("guard readiness rejects a missing or changed photo-position CHECK", async () => {
  const f = await photosFixture();
  try {
    const checks = await f.db.c.query<{ name: string }>(`SELECT conname name FROM pg_constraint
      WHERE conrelid='"ListingPhoto"'::regclass AND contype='c' AND pg_get_constraintdef(oid) LIKE '%position%'`);
    expect(checks.rows).toHaveLength(1);
    const name = checks.rows[0]!.name.replaceAll('"', '""');
    await f.db.c.query(`ALTER TABLE "ListingPhoto" DROP CONSTRAINT "${name}"`);
    await expect(provisionGuardOwner(f.db.c, f.db.schema, f.guard)).rejects.toThrow("GUARD_PHOTO_SCHEMA_DRIFT");
    await f.db.c.query(`ALTER TABLE "ListingPhoto" ADD CONSTRAINT "${name}" CHECK(position BETWEEN 0 AND 15)`);
    await expect(provisionGuardOwner(f.db.c, f.db.schema, f.guard)).rejects.toThrow("GUARD_PHOTO_SCHEMA_DRIFT");
  } finally { await f.close(); }
});