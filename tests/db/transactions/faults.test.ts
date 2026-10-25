import { describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { executeGuarded } from "../../../src/server/transactions/kernel";
import { kernelFixture } from "./kernel-fixture";
import { commitAckProxy } from "./commit-proxy";

describe("real COMMIT fault boundaries", () => {
  it("reconciles the authoritative receipt and business truth after dropping actual COMMIT ACK", async () => {
    const proxy = await commitAckProxy(process.env.TEST_DATABASE_URL!);
    const f = await kernelFixture(proxy.url);
    try {
      const definition = { ...f.definition, mutate: async (...args: Parameters<typeof f.definition.mutate>) => {
        const result = await f.definition.mutate(...args);
        proxy.arm(); // After adapter connection setup, before this command's real COMMIT.
        return result;
      } };
      const accepted = await executeGuarded(f.client,definition,"lost-ack",{ value: 0 });
      expect(proxy.dropped()).toBe(1);
      expect((await f.db.c.query('SELECT count(*)::int n FROM "StockAdjustment"')).rows[0].n).toBe(1);
      expect((await executeGuarded(f.client,f.definition,"lost-ack",{ value: 0 })).receipt_id).toBe(accepted.receipt_id);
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
    const f = await kernelFixture();
    try {
      const definition = { ...f.definition, mutate: async (...args: Parameters<typeof f.definition.mutate>) => {
        if (boundary === "after-outbox") await f.definition.mutate(...args);
        else await args[0].$executeRawUnsafe('INSERT INTO "Outbox" VALUES ($1::uuid,\'Fixture\',\'{}\',\'Fixture\',$1::uuid,0,\'PENDING\',0)',args[1]);
        throw new Error("injected before COMMIT");
      } };
      await expect(executeGuarded(f.client,definition,"interrupted",{ value: 0 })).rejects.toThrow("injected");
      expect((await f.db.c.query('SELECT count(*)::int n FROM "Outbox"')).rows[0].n).toBe(0);
    } finally { await f.close(); }
  });
});
