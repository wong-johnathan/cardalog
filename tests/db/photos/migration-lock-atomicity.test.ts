import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import pg from "pg";
import { expect, test } from "vitest";
import { historicalPhotosFixture } from "./historical-fixture";

const migration = (name: string) => readFile(`prisma/migrations/${name}/migration.sql`, "utf8");

test("026 and 027 lock-timeout failures roll back atomically and retry without row drift", async () => {
  const photoIds = Array.from({ length: 15 }, () => randomUUID());
  const f = await historicalPhotosFixture({ seed: async (c, ids) => {
    for (const [position, id] of photoIds.entries()) {
      await c.query(`INSERT INTO "ListingPhoto"(id,listing_id,object_key,position,label,etag,byte_size,finalized_at)
        VALUES($1,$2,$3,$4,$5,'fixture-etag',4,'2026-01-01')`, [id, ids.listing, `fixture-${id}`, position, `label-${position}`]);
    }
  } });
  const blocker = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL });
  await blocker.connect();
  try {
    await f.db.c.query(await migration("202610290025_deletion_compaction"));
    const rowsBefore = (await f.db.c.query('SELECT id,listing_id,object_key,position,label,etag,byte_size::text,finalized_at FROM "ListingPhoto" ORDER BY id')).rows;

    await blocker.query(`SET search_path TO "${f.db.schema}"`);
    await blocker.query('BEGIN');
    await blocker.query('LOCK TABLE "ListingPhoto" IN ACCESS SHARE MODE');
    await expect(f.db.c.query(await migration("202610290026_listingphoto_position_deferrable"))).rejects.toMatchObject({ code: "55P03" });
    await f.db.c.query('ROLLBACK');
    expect((await f.db.c.query(`SELECT condeferrable FROM pg_constraint WHERE conrelid='"ListingPhoto"'::regclass AND conname='ListingPhoto_listing_id_position_key'`)).rows)
      .toEqual([{ condeferrable: false }]);
    expect((await f.db.c.query('SELECT id,listing_id,object_key,position,label,etag,byte_size::text,finalized_at FROM "ListingPhoto" ORDER BY id')).rows).toEqual(rowsBefore);
    await blocker.query('ROLLBACK');
    await f.db.c.query(await migration("202610290026_listingphoto_position_deferrable"));
    expect((await f.db.c.query(`SELECT condeferrable,condeferred FROM pg_constraint WHERE conrelid='"ListingPhoto"'::regclass AND conname='ListingPhoto_listing_id_position_key'`)).rows)
      .toEqual([{ condeferrable: true, condeferred: false }]);

    await blocker.query('BEGIN');
    await blocker.query('LOCK TABLE "ListingPhoto" IN ACCESS SHARE MODE');
    await expect(f.db.c.query(await migration("202610290027_listingphoto_cleanup_enqueue"))).rejects.toMatchObject({ code: "55P03" });
    await f.db.c.query('ROLLBACK');
    expect((await f.db.c.query("SELECT to_regprocedure('listing_photo_remove_enqueue_v1(uuid,uuid[])') installed")).rows[0].installed).toBeNull();
    expect((await f.db.c.query('SELECT id,listing_id,object_key,position,label,etag,byte_size::text,finalized_at FROM "ListingPhoto" ORDER BY id')).rows).toEqual(rowsBefore);
    await blocker.query('ROLLBACK');
    await f.db.c.query(await migration("202610290027_listingphoto_cleanup_enqueue"));
    expect((await f.db.c.query("SELECT to_regprocedure('listing_photo_remove_enqueue_v1(uuid,uuid[])') installed")).rows[0].installed).not.toBeNull();
    expect((await f.db.c.query('SELECT id,listing_id,object_key,position,label,etag,byte_size::text,finalized_at FROM "ListingPhoto" ORDER BY id')).rows).toEqual(rowsBefore);
  } finally {
    await blocker.query('ROLLBACK').catch(() => {});
    await blocker.end();
    await f.close();
  }
}, 30000);