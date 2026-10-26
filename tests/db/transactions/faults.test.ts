import { describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { executeGuarded, UnknownCommit } from "../../../src/server/transactions/kernel";
import { kernelFixture } from "./kernel-fixture";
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
    const f = await kernelFixture();
    try {
      const original = f.definition.mutate;
      const definition = { ...f.definition, mutate: async (...args: Parameters<typeof original>) => {
        const accepted = await original(...args);
        await args[0].$executeRawUnsafe('UPDATE "Lot" SET quantity=1');
        return accepted;
      } };
      await expect(executeGuarded(f.client,definition,"bad-commit",{ value: 0 })).rejects.toThrow();
      expect((await f.db.c.query('SELECT count(*)::int n FROM "MutationReceipt" WHERE command=\'Fixture.v1\'')).rows[0].n).toBe(0);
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
