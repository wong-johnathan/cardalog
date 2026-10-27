import { randomUUID } from "node:crypto";
import pg from "pg";
import { expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { lockUsers, lockStockAndRows, type Tx, type LockPlan } from "../../../src/server/transactions/locks";
import { kernelFixture } from "./kernel-fixture";

it("barriers after every COMPLETE acquisition stage prove no later row scope is acquired early and lots use stable FIFO ties", async () => {
  const f = await kernelFixture();
  const observer = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL });
  await observer.connect();
  try {
    await observer.query(`SET search_path TO "${f.db.schema}"`);
    const tied = [randomUUID(), randomUUID()].sort();
    for (const id of tied) await f.db.c.query('INSERT INTO "Lot"(id,user_id,variant_id,condition,quantity,unit_cost_cents,cost_provenance,acquired_at,fifo_tie_id) VALUES ($1,$2,$3,\'LP\',1,NULL,\'UNKNOWN\',\'2000-01-01T00:00:00Z\',$4)', [id, f.ids.seller, f.ids.variant, tied[0]]);
    const plan: LockPlan = { kind: "COMPLETE", seller: f.ids.seller, buyer: f.ids.buyer, variant: f.ids.variant, listing_ids: [f.ids.listing], reservation_ids: [f.ids.reservation], lot_ids: [f.ids.lot, ...tied].reverse() };
    let stage = 0;
    const stages: string[] = [];
    await f.client.$transaction(async (tx) => {
      const inspect = async (sql: string, result: unknown) => {
        if (sql.includes('FROM "User"')) { stage = 1; stages.push("users"); }
        else if (sql.includes("pg_advisory_xact_lock")) { stages.push("advisory"); return; }
        else if (sql.includes('FROM "StockVersion"')) { stages.push("stock-version"); return; }
        else if (sql.includes('FROM "Listing"')) { stage = 2; stages.push("listing"); }
        else if (sql.includes('FROM "Reservation"')) { stage = 3; stages.push("reservation"); }
        else if (sql.includes('FROM "Lot"')) {
          stage = 4; stages.push("lots");
          expect((result as { id: string }[]).map((row) => row.id)).toEqual([...tied, f.ids.lot]);
        } else return;
        for (const [table, acquiredAt] of [["User", 1], ["Listing", 2], ["Reservation", 3], ["Lot", 4]] as const) {
          await observer.query("BEGIN");
          const probe = observer.query(`SELECT id FROM "${table}" ORDER BY id FOR UPDATE NOWAIT`);
          if (stage >= acquiredAt) await expect(probe).rejects.toMatchObject({ code: "55P03" });
          else await expect(probe).resolves.toBeDefined();
          await observer.query("ROLLBACK");
        }
      };
      // Test-side interception only; production locks execute unchanged against real sessions.
      const watched = new Proxy(tx, { get(target, property) {
        if (property !== "$queryRawUnsafe") return Reflect.get(target, property);
        return async (sql: string, ...params: unknown[]) => { const result = await target.$queryRawUnsafe(sql, ...params); await inspect(sql, result); return result; };
      } }) as Tx;
      await lockUsers(watched, plan); await lockStockAndRows(watched, plan);
    });
    expect(stages).toEqual(["users", "advisory", "advisory", "stock-version", "stock-version", "listing", "reservation", "lots"]);
  } finally { await observer.end(); await f.close(); }
});
