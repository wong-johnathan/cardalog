import { randomUUID } from "node:crypto";
import { expect, test, vi } from "vitest";
import { z } from "zod";
import { executeGuarded } from "../../../src/server/transactions/kernel";
import { database, seed } from "../schema/fixtures";
import { photosFixture } from "./fixture";

vi.mock("server-only", () => ({}));

// New 026 behavior; historical 001-024 characterization remains separate.
test("photo position uniqueness is statement-immediate and deferrable after 026", async () => {
  const db = await database();
  try {
    const rows = (await db.c.query(`SELECT conname,condeferrable,condeferred,convalidated,
      pg_get_constraintdef(oid) definition FROM pg_constraint
      WHERE conrelid='"ListingPhoto"'::regclass AND conname='ListingPhoto_listing_id_position_key'`)).rows;
    expect(rows).toEqual([{
      conname: "ListingPhoto_listing_id_position_key", condeferrable: true,
      condeferred: false, convalidated: true,
      definition: 'UNIQUE (listing_id, "position") DEFERRABLE',
    }]);
  } finally { await db.close(); }
});

test("explicitly deferred duplicate positions are rejected at seal before commit", async () => {
  const db = await database();
  const photoIds = [randomUUID(), randomUUID()];
  try {
    const ids = await seed(db.c);
    await db.c.query("BEGIN");
    await db.c.query('ALTER TABLE "ListingPhoto" DISABLE TRIGGER guard_admit');
    for (const [position, id] of photoIds.entries()) await db.c.query(
      'INSERT INTO "ListingPhoto"(id,listing_id,object_key,position,label,finalized_at) VALUES($1,$2,$3,$4,$5,clock_timestamp())',
      [id, ids.listing, `fixture-${id}`, position, `photo-${position}`],
    );
    await db.c.query('ALTER TABLE "ListingPhoto" ENABLE TRIGGER guard_admit');
    await db.c.query("COMMIT");

    await db.c.query("BEGIN");
    await db.c.query('ALTER TABLE "ListingPhoto" DISABLE TRIGGER guard_admit');
    await db.c.query('ALTER TABLE "ListingPhoto" DISABLE TRIGGER guard_effect');
    await db.c.query('SET CONSTRAINTS "ListingPhoto_listing_id_position_key" DEFERRED');
    await db.c.query('UPDATE "ListingPhoto" SET position=0 WHERE id=ANY($1::uuid[])', [photoIds]);
    await expect(db.c.query('SET CONSTRAINTS "ListingPhoto_listing_id_position_key" IMMEDIATE')).rejects.toMatchObject({ code: "23505" });
    await db.c.query("ROLLBACK");
    expect((await db.c.query('SELECT id,position FROM "ListingPhoto" WHERE id=ANY($1::uuid[]) ORDER BY position', [photoIds])).rows)
      .toEqual([{ id: photoIds[0], position: 0 }, { id: photoIds[1], position: 1 }]);
  } finally { await db.c.query("ROLLBACK"); await db.close(); }
});

test("guarded saved-photo command rejects a deferred duplicate at seal with zero effects", async () => {
  const photos = [randomUUID(), randomUUID()];
  const f = await photosFixture({ seed: async (c, ids) => {
    for (const [position, id] of photos.entries()) await c.query(
      `INSERT INTO "ListingPhoto"(id,listing_id,object_key,position,label,etag,byte_size,finalized_at)
       VALUES($1,$2,$3,$4,$5,'fixture-etag',4,'2026-01-01')`,
      [id, ids.listing, `fixture-final-${id}`, position, `photo-${position}`],
    );
  } });
  try {
    const command = executeGuarded(f.runtime, {
      command: "ListingPhotosSave.v1",
      schema: z.strictObject({ duplicate: z.literal(true) }),
      identity: { kind: "USER" as const, user_id: f.ids.seller, session_id: f.session },
      discover: async () => ({ kind: "OWNER" as const, owner: f.ids.seller, variant: f.ids.variant, listing_ids: [f.ids.listing], reservation_ids: [], lot_ids: [] }),
      authorize: async () => {},
      validateNew: async () => {},
      mutate: async (tx) => {
        await tx.$executeRawUnsafe('SET CONSTRAINTS "ListingPhoto_listing_id_position_key" DEFERRED');
        await tx.$executeRawUnsafe('UPDATE "ListingPhoto" SET position=0 WHERE id=ANY($1::uuid[])', photos);
        return { resource_kind: "Listing", resource_id: f.ids.listing, result_version: 1, outcome: "ACCEPTED" };
      },
      project: async () => ({}),
    }, randomUUID(), { duplicate: true });
    await expect(command).rejects.toThrow();
    expect((await f.db.c.query('SELECT id,position,label FROM "ListingPhoto" WHERE id=ANY($1::uuid[]) ORDER BY position', [photos])).rows)
      .toEqual([{ id: photos[0], position: 0, label: "photo-0" }, { id: photos[1], position: 1, label: "photo-1" }]);
    expect((await f.db.c.query(`SELECT count(*)::int n FROM "MutationReceipt" WHERE command='ListingPhotosSave.v1'`)).rows[0].n).toBe(0);
    expect((await f.db.c.query('SELECT version FROM "Listing" WHERE id=$1', [f.ids.listing])).rows).toEqual([{ version: 0 }]);
  } finally { await f.close(); }
}, 30000);
