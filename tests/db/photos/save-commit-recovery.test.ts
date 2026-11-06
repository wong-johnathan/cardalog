import { randomUUID } from "node:crypto";
import { PrismaPg } from "@prisma/adapter-pg";
import { expect, test, vi } from "vitest";
import { PrismaClient } from "../../../src/server/generated/prisma/client";
import { PhotosService } from "../../../src/server/photos/service";
import { commitAckProxy } from "../transactions/commit-proxy";
import { photosFixture } from "./fixture";

vi.mock("server-only", () => ({}));

test("saved removal reconciles a lost COMMIT acknowledgement exactly once under current authorization", async () => {
  const photoId = randomUUID();
  const f = await photosFixture({ seed: async (c, ids) => {
    await c.query(`INSERT INTO "ListingPhoto"(id,listing_id,object_key,position,label,etag,byte_size,finalized_at)
      VALUES($1,$2,$3,0,'lost-ack','fixture-etag',4,'2026-01-01')`, [photoId, ids.listing, `fixture-final-${photoId}`]);
  } });
  const proxy = await commitAckProxy(f.runtimeConnectionString);
  const proxied = new PrismaClient({ adapter: new PrismaPg({ connectionString: proxy.url, options: `-c search_path=${f.db.schema}` }, { schema: f.db.schema }) });
  const service = new PhotosService(
    proxied,
    { user_id: f.ids.seller, session_id: f.session },
    f.key,
    f.s3,
    async () => null,
    async () => null,
    async () => {},
  );
  const key = randomUUID();
  const request = { expected_version: 0, photos: [], idempotency_key: key };
  try {
    proxy.arm(true);
    await expect(service.save(f.ids.listing, request)).rejects.toThrow("UNKNOWN_COMMIT");
    expect(proxy.dropped()).toBe(1);
    expect((await f.db.c.query('SELECT id,position,label FROM "ListingPhoto" WHERE listing_id=$1', [f.ids.listing])).rows).toEqual([]);
    expect((await f.db.c.query('SELECT opaque_ref,state FROM "PhysicalCleanupQueue"')).rows)
      .toEqual([{ opaque_ref: photoId, state: "PENDING" }]);
    expect((await f.db.c.query('SELECT version FROM "Listing" WHERE id=$1', [f.ids.listing])).rows).toEqual([{ version: 1 }]);
    expect((await f.db.c.query(`SELECT count(*)::int n FROM "MutationReceipt" WHERE command='ListingPhotosSave.v1' AND client_key=$1`, [key])).rows[0].n).toBe(1);

    await f.db.c.query('ALTER TABLE "User" DISABLE TRIGGER guard_admit');
    await f.db.c.query('UPDATE "User" SET disabled_at=clock_timestamp() WHERE id=$1', [f.ids.seller]);
    await f.db.c.query('ALTER TABLE "User" ENABLE TRIGGER guard_admit');
    proxy.restore();
    await expect(service.save(f.ids.listing, request)).rejects.toThrow("FORBIDDEN");

    await f.db.c.query('ALTER TABLE "User" DISABLE TRIGGER guard_admit');
    await f.db.c.query('UPDATE "User" SET disabled_at=NULL WHERE id=$1', [f.ids.seller]);
    await f.db.c.query('ALTER TABLE "User" ENABLE TRIGGER guard_admit');
    expect(await service.save(f.ids.listing, request)).toMatchObject({ listing_id: f.ids.listing, version: 1, photos: [] });
    expect((await f.db.c.query('SELECT count(*)::int n FROM "PhysicalCleanupQueue" WHERE opaque_ref=$1', [photoId])).rows[0].n).toBe(1);
    expect((await f.db.c.query(`SELECT count(*)::int n FROM "MutationReceipt" WHERE command='ListingPhotosSave.v1' AND client_key=$1`, [key])).rows[0].n).toBe(1);
  } finally {
    await proxied.$disconnect().catch(() => {});
    await proxy.close();
    await f.close();
  }
}, 30000);
