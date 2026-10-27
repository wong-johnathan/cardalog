import { readFile } from "node:fs/promises";
import pg from "pg";
import { describe, expect, it } from "vitest";

describe("B1 PostgreSQL migration contract", () => {
  it("installs all identity, stock, receipt and deletion compartments", async () => {
    const client = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL });
    await client.connect();
    try {
      const sql = await readFile("prisma/migrations/202610250001_initial/migration.sql", "utf8");
      await client.query("BEGIN");
      await client.query(sql);
      for (const name of ["Game", "Card", "Printing", "Variant", "Lot", "Reservation", "ReservationRevision", "ReservationAllocation", "Transfer", "SaleAllocation", "LedgerEntry", "MutationReceipt", "DeletionRecord", "RetainedEvidence"]) {
        const result = await client.query("SELECT to_regclass($1) IS NOT NULL AS present", [`\"${name}\"`]);
        expect(result.rows[0].present, name).toBe(true);
      }
      await client.query("ROLLBACK");
    } finally { await client.end(); }
  });
});
