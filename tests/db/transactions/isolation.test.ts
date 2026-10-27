import { expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { executeGuarded } from "../../../src/server/transactions/kernel";
import type { Tx } from "../../../src/server/transactions/locks";
import { kernelFixture } from "./kernel-fixture";

it.each(["READ UNCOMMITTED", "REPEATABLE READ", "SERIALIZABLE"])("actual kernel rejects pre-established %s before discovery or effects", async (isolation) => {
  const f = await kernelFixture();
  let discovered = false;
  try {
    // Keep the real Prisma transaction/driver, but deliberately establish an
    // unsupported server transaction before calling the actual kernel body.
    const db = new Proxy(f.client, { get(target, property, receiver) {
      if (property !== "$transaction") return Reflect.get(target, property, receiver);
      return (body: (tx: Tx) => Promise<unknown>) => target.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`SET TRANSACTION ISOLATION LEVEL ${isolation}`);
        await tx.$queryRawUnsafe('SELECT count(*) FROM "User"');
        await tx.$executeRawUnsafe("SET LOCAL cardalog.guard='read committed'");
        return body(tx);
      });
    } });
    await expect(executeGuarded(db, { ...f.definition, discover: async () => { discovered = true; return f.definition.discover(); } }, "bad-isolation", { value: 0 })).rejects.toThrow("unsupported transaction isolation");
    expect(discovered).toBe(false);
    expect((await f.db.c.query('SELECT count(*)::int n FROM "StockAdjustment"')).rows[0].n).toBe(0);
    expect((await f.db.c.query('SELECT count(*)::int n FROM "MutationReceipt" WHERE command=\'Fixture.v1\'')).rows[0].n).toBe(0);
  } finally { await f.close(); }
});

it("old/missing database function contract fails before discovery, never falls back to cooperative locks", async () => {
  const f = await kernelFixture();
  let discovered = false;
  try {
    await f.db.c.query("DROP FUNCTION require_read_committed_v1()");
    await expect(executeGuarded(f.client, { ...f.definition, discover: async () => { discovered = true; return f.definition.discover(); } }, "old-database", { value: 0 })).rejects.toThrow();
    expect(discovered).toBe(false);
  } finally { await f.close(); }
});
