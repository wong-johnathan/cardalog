import { describe, expect, it } from "vitest";
import { database, seed } from "./fixtures";

describe("direct SQL final-state and immutable contracts", () => {
  it.each([
    ['UPDATE "Lot" SET quantity=1', "overpin"],
    ['UPDATE "Listing" SET quantity=4', "open offer overflow"],
    ['UPDATE "Reservation" SET quantity=3', "current quantity"],
    ['UPDATE "Reservation" SET status=\'PROCESSING\'', "durable processing"],
    ['UPDATE "Reservation" SET status=\'COMPLETED\',completed_at=now(),completed_cause=\'BUYER\'', "incomplete bundle"],
    ['UPDATE "ReservationRevision" SET effective_cost_total_cents=199', "immutable revision"],
    ['DELETE FROM "ReservationAllocation"', "immutable allocation"],
    ['UPDATE "Lot" SET unit_cost_cents=101,cost_version=1', "unaccepted pinned cost"],
    ['UPDATE "Reservation" SET due_at=due_at+interval \'1 hour\'', "immutable clock"],
    ['UPDATE "ReservationAllocation" SET condition=\'LP\'', "condition compatibility"],
    ['UPDATE "Lot" SET cost_provenance=\'UNKNOWN\'', "null provenance equivalence"],
  ])("rejects %s at write or deferred commit (%s)", async (sql) => {
    const db = await database();
    try {
      await seed(db.c);
      await db.c.query("BEGIN");
      await expect((async () => { await db.c.query(sql); await db.c.query("COMMIT"); })()).rejects.toThrow();
      await db.c.query("ROLLBACK");
      expect((await db.c.query('SELECT quantity FROM "Lot"')).rows[0].quantity).toBe(5);
    } finally { await db.close(); }
  });
  it("commits circular non-null pointers and cancels without deleting accepted history", async () => {
    const db = await database();
    try {
      await seed(db.c);
      await db.c.query('UPDATE "Reservation" SET status=\'CANCELLED\',version=1');
      await db.c.query('UPDATE "Lot" SET quantity=0,version=1');
      expect((await db.c.query('SELECT count(*)::int AS n FROM "ReservationAllocation"')).rows[0].n).toBe(1);
    } finally { await db.close(); }
  });
});
