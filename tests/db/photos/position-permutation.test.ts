import { randomUUID } from "node:crypto";
import { expect, test, vi } from "vitest";
import { z } from "zod";
import { photosFixture } from "./fixture";
import { executeGuarded } from "../../../src/server/transactions/kernel";

vi.mock("server-only", () => ({}));

// Migration mechanism proof, not API/save-service acceptance.
test("026 allows reverse, rotate, full swap and identity with one retained-ID UPDATE and unchanged frozen facts", async () => {
  const ids = Array.from({ length: 15 }, () => randomUUID());
  const f = await photosFixture({ seed: async (c, listing) => {
    for (const [position, id] of ids.entries()) {
      await c.query(`INSERT INTO "ListingPhoto"(id,listing_id,object_key,position,label,etag,byte_size,finalized_at,upload_token_hash,upload_token_expires_at,upload_token_consumed_at)
        VALUES ($1,$2,$3,$4,$5,'fixture-etag',4,'2026-01-01','fixture-hash','2026-01-01','2026-01-01')`, [id, listing.listing, `fixture-final-${id}`, position, `label-${position}`]);
    }
  } });
  try {
    const frozen = async () => (await f.db.c.query(`SELECT id,listing_id,object_key,label,etag,byte_size,finalized_at,upload_token_hash,upload_token_expires_at,upload_token_consumed_at,upload_revoked_at
      FROM "ListingPhoto" WHERE listing_id=$1 ORDER BY id`, [f.ids.listing])).rows;
    const before = await frozen();
    const swap = [...ids]; [swap[0], swap[14]] = [swap[14]!, swap[0]!];
    const permutations = [[...ids].reverse(), [...ids.slice(1), ids[0]!], swap, ids];
    for (const [index, order] of permutations.entries()) {
      const result = await executeGuarded(f.runtime, {
        command: "ListingPhotosSave.v1", schema: z.strictObject({ ids: z.array(z.uuid()).length(15) }),
        identity: { kind: "USER", user_id: f.ids.seller, session_id: f.session },
        discover: async (tx) => {
          const [listing] = await tx.$queryRawUnsafe<{ variant_id: string }[]>('SELECT variant_id FROM "Listing" WHERE id=$1::uuid AND seller_id=$2::uuid', f.ids.listing, f.ids.seller);
          return { kind: "OWNER", owner: f.ids.seller, variant: listing!.variant_id, listing_ids: [f.ids.listing], reservation_ids: [], lot_ids: [] };
        },
        authorize: async () => {}, validateNew: async () => {},
        mutate: async (tx) => {
          expect(await tx.$executeRawUnsafe(`UPDATE "ListingPhoto" p SET position=m.ordinal::int-1
            FROM unnest($1::uuid[]) WITH ORDINALITY m(id,ordinal) WHERE p.id=m.id AND p.listing_id=$2::uuid`, order, f.ids.listing)).toBe(15);
          await tx.$executeRawUnsafe('UPDATE "StockVersion" SET version=version+1 WHERE user_id=$1::uuid AND variant_id=$2::uuid', f.ids.seller, f.ids.variant);
          const [listing] = await tx.$queryRawUnsafe<{ version: number }[]>('UPDATE "Listing" SET version=version+1 WHERE id=$1::uuid RETURNING version', f.ids.listing);
          return { resource_kind: "Listing", resource_id: f.ids.listing, result_version: listing!.version, outcome: "ACCEPTED" };
        },
        project: async (tx) => tx.$queryRawUnsafe<{ id: string; position: number }[]>('SELECT id,position FROM "ListingPhoto" WHERE listing_id=$1::uuid ORDER BY position', f.ids.listing),
      }, randomUUID(), { ids: order });
      expect(result.accepted.result_version).toBe(index + 1);
      expect(result.current).toEqual(order.map((id, position) => ({ id, position })));
      expect(await frozen()).toEqual(before);
    }
    expect((await f.db.c.query(`SELECT count(*)::int n FROM "MutationReceipt" WHERE command='ListingPhotosSave.v1'`)).rows[0].n).toBe(4);
    console.info("F3_026_PERMUTATIONS", JSON.stringify({ permutations: 4, retained_per_permutation: 15, frozen_facts_unchanged: true, receipts: 4, listing_version: 4 }));
  } finally { await f.close(); }
});
