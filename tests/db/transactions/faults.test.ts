import { describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { executeGuarded, UnknownCommit } from "../../../src/server/transactions/kernel";
import type { Tx } from "../../../src/server/transactions/locks";
import { commitAckProxy } from "./commit-proxy";
import { runtimeFixture } from "./runtime-fixture";
import pg from "pg";

describe("real COMMIT fault boundaries", () => {
  it("routes a normal bounded transaction to the actual upstream PostgreSQL", async () => {
    const proxy = await commitAckProxy(process.env.TEST_DATABASE_URL!);
    const direct = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL, connectionTimeoutMillis: 1000 });
    const via = new pg.Client({ connectionString: proxy.url, connectionTimeoutMillis: 1000, query_timeout: 1000 });
    try {
      await direct.connect(); await via.connect();
      await via.query("BEGIN");
      const actual = await via.query("SELECT current_setting('port') AS port, current_database() AS db");
      const expected = await direct.query("SELECT current_setting('port') AS port, current_database() AS db");
      expect(actual.rows).toEqual(expected.rows);
      await via.query("COMMIT");
      expect(proxy.dropped()).toBe(0);
    } finally { await via.end(); await direct.end(); await proxy.close(); }
  });
  it.each([false,true])("reconciles actual withheld COMMIT ACK (primary unavailable=%s)", async (unavailable) => {
    const proxy = await commitAckProxy(process.env.TEST_DATABASE_URL!);
    const f = await runtimeFixture({connectionString:proxy.url});
    try {
      let mutations = 0;
      const definition = { ...f.definition, mutate: async (...args: Parameters<typeof f.definition.mutate>) => {
        mutations++;
        const result = await f.definition.mutate(...args);
        proxy.arm(unavailable); // After adapter connection setup, before this command's real COMMIT.
        return result;
      } };
      let receipt: string;
      if (unavailable) {
        await expect(executeGuarded(f.runtime,definition,"lost-ack",{ value: 0 })).rejects.toBeInstanceOf(UnknownCommit);
        // This separate connection never traversed the fault proxy; truth is committed on primary.
        receipt = (await f.db.c.query('SELECT id FROM "MutationReceipt" WHERE command=\'Fixture.v1\'')).rows[0].id;
        proxy.restore();
      } else {
        receipt = (await executeGuarded(f.runtime,definition,"lost-ack",{ value: 0 })).receipt_id;
        expect(proxy.connections()).toBeGreaterThanOrEqual(2); // New healthy primary connection for recovery.
      }
      expect(proxy.dropped()).toBe(1);
      expect((await f.db.c.query('SELECT count(*)::int n FROM "StockAdjustment"')).rows[0].n).toBe(1);
      const expired = { ...definition, validateNew: async () => { throw new Error("PREVIEW_STALE"); } };
      expect((await executeGuarded(f.runtime,expired,"lost-ack",{ value: 0 })).receipt_id).toBe(receipt);
      expect(mutations).toBe(1);
      expect((await f.db.c.query('SELECT count(*)::int n FROM "MutationReceipt" WHERE command=\'Fixture.v1\'')).rows[0].n).toBe(1);
      expect((await f.db.c.query('SELECT count(*)::int n FROM "Outbox"')).rows[0].n).toBe(1);
      expect((await f.db.c.query('SELECT quantity FROM "Lot"')).rows[0].quantity).toBe(5);
    } finally { await f.close(); await proxy.close(); }
  });
  it("rolls back receipt and all effect rows on deferred constraint failure", async () => {
    const f = await runtimeFixture();
    try {
      let reached = false, receiptVisible = false;
      // LISTING is an installed closed recipe. The old Lot UPDATE was not:
      // a generic toThrow falsely counted its early 42501 as deferred failure.
      // Four offered + two pinned exceed five owned only at final validation.
      const definition = { ...f.definition, command: "OfferFixture.v1", mutate: async (tx: Tx, id: string) => {
        await tx.$executeRawUnsafe('INSERT INTO "Listing"(id,seller_id,variant_id,condition,quantity,unit_price_cents,status) VALUES ($1::uuid,$2::uuid,$3::uuid,\'NM\',4,150,\'ACTIVE\')',id,f.ids.seller,f.ids.variant);
        await tx.$executeRawUnsafe('UPDATE "StockVersion" SET version=version+1 WHERE user_id=$1::uuid AND variant_id=$2::uuid',f.ids.seller,f.ids.variant);
        reached = true;
        return {resource_kind:"Listing",resource_id:id,result_version:0,outcome:"ACCEPTED"};
      }, project: async (tx: Tx, accepted: {resource_id:string}) => {
        const rows = await tx.$queryRawUnsafe<{n:number}[]>('SELECT count(*)::int n FROM "MutationReceipt" WHERE resource_id=$1::uuid',accepted.resource_id);
        receiptVisible = rows[0]!.n === 1;
        return {exists:true};
      } };
      await expect(executeGuarded(f.runtime,definition,"bad-commit",{ value: 0 })).rejects.toMatchObject({meta: {driverAdapterError: {cause: {originalCode: "23514"}}}});
      expect(reached).toBe(true);
      expect(receiptVisible).toBe(true);
      expect((await f.db.c.query('SELECT count(*)::int n FROM "MutationReceipt" WHERE client_key=\'bad-commit\'')).rows[0].n).toBe(0);
      expect((await f.db.c.query('SELECT count(*)::int n FROM "Listing"')).rows[0].n).toBe(1);
      expect((await f.db.c.query('SELECT sum(quantity)::int n FROM "Listing"')).rows[0].n).toBe(0);
      expect((await f.db.c.query('SELECT version FROM "StockVersion"')).rows.map(r=>r.version)).toEqual([0,0]);
      expect((await f.db.c.query('SELECT count(*)::int n FROM "StockAdjustment"')).rows[0].n).toBe(0);
      expect((await f.db.c.query('SELECT count(*)::int n FROM "Outbox"')).rows[0].n).toBe(0);
      expect((await f.db.c.query('SELECT quantity FROM "Lot"')).rows[0].quantity).toBe(5);
    } finally { await f.close(); }
  });
  it.each(["after-audit","after-outbox"])("rolls back callback interruption %s", async (boundary) => {
    const f = await runtimeFixture();
    try {
      const definition = { ...f.definition, mutate: async (...args: Parameters<typeof f.definition.mutate>) => {
        if (boundary === "after-outbox") await f.definition.mutate(...args);
        else await args[0].$executeRawUnsafe('INSERT INTO "Outbox" VALUES ($1::uuid,\'Fixture\',\'{}\',\'Fixture\',$1::uuid,0,\'PENDING\',0)',args[1]);
        throw new Error("injected before COMMIT");
      } };
      await expect(executeGuarded(f.runtime,definition,"interrupted",{ value: 0 })).rejects.toThrow("injected");
      expect((await f.db.c.query('SELECT count(*)::int n FROM "Outbox"')).rows[0].n).toBe(0);
    } finally { await f.close(); }
  });
});
