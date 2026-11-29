import pg from "pg";
import { expect, it } from "vitest";
import { withDisposablePostgres } from "../../scripts/disposable-postgres.mjs";
import { IdSchema } from "../../src/contracts/common";
import { fixtureUuid, fixtureUuidSql } from "./seed-ids";

it("PostgreSQL seed UUID expressions match JS references and reject the old raw-md5 control", async () => {
  await withDisposablePostgres(process.env, async url => {
    const db = new pg.Client({connectionString: url});
    await db.connect();
    try {
      for (const label of ["r7-card-1", "r7-print-100000", "r7-variant-1", "r7-variant-100000", `${fixtureUuid("owner-0")}-lot-10000`]) {
        const result = await db.query(`SELECT ${fixtureUuidSql("$1::text")} id`, [label]);
        expect(result.rows[0].id).toBe(fixtureUuid(label));
        expect(IdSchema.safeParse(result.rows[0].id).success).toBe(true);
      }
      const raw = (await db.query("SELECT md5('r7-variant-1')::uuid id")).rows[0].id;
      expect(IdSchema.safeParse(raw).success).toBe(false);
    } finally { await db.end(); }
    return 0;
  });
});
