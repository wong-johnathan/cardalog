import { expect, test } from "vitest";
import { database } from "../schema/fixtures";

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
