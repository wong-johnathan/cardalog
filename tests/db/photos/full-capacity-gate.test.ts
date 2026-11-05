import { randomUUID } from "node:crypto";
import { expect, test, vi } from "vitest";
import { z } from "zod";
import { historicalPhotosFixture } from "./historical-fixture";
import { executeGuarded } from "../../../src/server/transactions/kernel";
import type { Tx } from "../../../src/server/transactions/locks";

vi.mock("server-only", () => ({}));

// Characterization of the explicit F3 stop gate, not acceptance of photo save.
// All mutation attempts use the restricted LOGIN and installed LISTING recipe.
test("001-024 full-capacity photo permutation has no legal temporary slot or identity-preserving reinsertion", async () => {
  const photoIds = Array.from({ length: 15 }, () => randomUUID());
  const f = await historicalPhotosFixture({ seed: async (c, ids) => {
    for (const [position, id] of photoIds.entries()) {
      await c.query('INSERT INTO "ListingPhoto"(id,listing_id,object_key,position,label,finalized_at) VALUES ($1,$2,$3,$4,$5,now())',
        [id, ids.listing, `fixture-final-${id}`, position, `photo-${position}`]);
    }
  } });
  try {
    // Test-only registration of the proposed service command and its exact DML.
    // No trigger, constraint, helper, owner or runtime scope is weakened.
    await f.db.c.query(`INSERT INTO "${f.db.schema}_guard".command VALUES ($1,'ListingPhotosSave.v1','LISTING',1)`, [f.role]);
    await f.db.c.query(`GRANT DELETE ON "ListingPhoto" TO "${f.role}"`);
    const constraints = (await f.db.c.query<{ name: string; definition: string; deferrable: boolean }>(
      `SELECT conname name,pg_get_constraintdef(oid) definition,condeferrable deferrable FROM pg_constraint WHERE conrelid='"ListingPhoto"'::regclass ORDER BY conname`,
    )).rows;
    expect(constraints).toContainEqual(expect.objectContaining({ definition: 'UNIQUE (listing_id, "position")', deferrable: false }));
    expect(constraints.some((c) => c.definition.includes('"position" >= 0') && c.definition.includes('"position" <= 14'))).toBe(true);
    const before = (await f.db.c.query('SELECT id,position,label FROM "ListingPhoto" WHERE listing_id=$1 ORDER BY position', [f.ids.listing])).rows;
    expect(before).toHaveLength(15);
    const probe = async (name: string, mutate: (tx: Tx) => Promise<void>, expected: string) => {
      let reached = false;
      await expect(executeGuarded(f.runtime, {
        command: "ListingPhotosSave.v1", schema: z.strictObject({ probe: z.string() }),
        identity: { kind: "USER", user_id: f.ids.seller, session_id: f.session },
        discover: async () => ({ kind: "OWNER", owner: f.ids.seller, variant: f.ids.variant, listing_ids: [f.ids.listing], reservation_ids: [], lot_ids: [] }),
        authorize: async () => {}, validateNew: async () => {},
        mutate: async (tx) => {
          reached = true;
          try { await mutate(tx); }
          catch (error) {
            // Retain only the known refusal classification, never SQL/keys.
            const text = JSON.stringify(error);
            if (text.includes(expected)) throw new Error(`GATE_${expected}`);
            throw error;
          }
          throw new Error("PROBE_UNEXPECTEDLY_SUCCEEDED");
        },
        project: async () => ({}),
      }, randomUUID(), { probe: name })).rejects.toThrow(`GATE_${expected}`);
      expect(reached).toBe(true);
      expect((await f.db.c.query('SELECT id,position,label FROM "ListingPhoto" WHERE listing_id=$1 ORDER BY position', [f.ids.listing])).rows).toEqual(before);
      console.info("F3_PHOTO_GATE", JSON.stringify({ probe: name, refusal: expected, persisted_photos: before.length, unchanged: true }));
    };
    await probe("single-row swap", async (tx) => {
      await tx.$executeRawUnsafe('UPDATE "ListingPhoto" SET position=14 WHERE id=$1::uuid', photoIds[0]);
    }, "23505");
    await probe("single-statement full permutation", async (tx) => {
      await tx.$executeRawUnsafe('UPDATE "ListingPhoto" SET position=14-position WHERE listing_id=$1::uuid', f.ids.listing);
    }, "23505");
    await probe("temporary slot outside capacity", async (tx) => {
      await tx.$executeRawUnsafe('UPDATE "ListingPhoto" SET position=15 WHERE id=$1::uuid', photoIds[0]);
    }, "23514");
    await probe("delete and reinsert same finalized identity", async (tx) => {
      const rows = await tx.$queryRawUnsafe<{ object_key: string; label: string }[]>('SELECT object_key,label FROM "ListingPhoto" WHERE id=$1::uuid', photoIds[0]);
      await tx.$executeRawUnsafe('DELETE FROM "ListingPhoto" WHERE id=$1::uuid', photoIds[0]);
      await tx.$executeRawUnsafe('INSERT INTO "ListingPhoto"(id,listing_id,object_key,position,label,finalized_at) VALUES ($1::uuid,$2::uuid,$3,0,$4,now())', photoIds[0], f.ids.listing, rows[0]!.object_key, rows[0]!.label);
    }, "listingphoto scope denied");
    expect((await f.db.c.query('SELECT count(*)::int n FROM "MutationReceipt" WHERE command=\'ListingPhotosSave.v1\'')).rows[0].n).toBe(0);
  } finally { await f.close(); }
});
