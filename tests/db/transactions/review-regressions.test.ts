import { expect, it, vi } from "vitest";
import type { PrismaClient } from "../../../src/server/generated/prisma/client";
vi.mock("server-only", () => ({}));
import { executeGuarded, UnknownCommit } from "../../../src/server/transactions/kernel";
import { provisionGuardOwner } from "../../../prisma/provision-guard-owner";
import { runtimeFixture } from "./runtime-fixture";
import { commitAckProxy } from "./commit-proxy";
import type { Tx } from "../../../src/server/transactions/locks";
type Callback = (tx: Tx) => Promise<unknown>;
type Options = { maxWait?: number; timeout?: number; isolationLevel?: "ReadCommitted" };

it("TL-CR01 valid adjustment commits under caller ALL IMMEDIATE", async () => {
  const f = await runtimeFixture();
  try {
    const db = { $transaction: ((callback: Callback, options: Options) => f.runtime.$transaction(async (tx) => {
      await tx.$executeRawUnsafe("SET CONSTRAINTS ALL IMMEDIATE"); return callback(tx);
    }, options)) as PrismaClient["$transaction"] };
    const result = await executeGuarded(db as PrismaClient, f.definition, "early-adjustment", { value: 0 });
    expect(result.accepted.resource_kind).toBe("StockAdjustment");
  } finally { await f.close(); }
});

for (const state of ["revoked", "expired", "disabled", "authorized"] as const) {
  it(`TL-CR02 actual lost ACK recovery with current authorization ${state}`, async () => {
    const proxy = await commitAckProxy(process.env.TEST_DATABASE_URL!);
    const f = await runtimeFixture({ connectionString: proxy.url });
    try {
      let attempts = 0;
      const db = { $transaction: (async (callback: Callback, options: Options) => {
        if (++attempts === 2 && state !== "authorized") {
          const table = state === "disabled" ? "User" : "Session";
          await f.db.c.query(`ALTER TABLE "${table}" DISABLE TRIGGER guard_admit`);
          try {
            if (state === "disabled") await f.db.c.query('UPDATE "User" SET disabled_at=now() WHERE id=$1', [f.ids.seller]);
            else await f.db.c.query(`UPDATE "Session" SET ${state === "revoked" ? "revoked_at=now()" : "expires_at=now()-interval '1 second'"} WHERE id=$1`, [f.session]);
          } finally { await f.db.c.query(`ALTER TABLE "${table}" ENABLE TRIGGER guard_admit`); }
        }
        return f.runtime.$transaction(callback, options);
      }) as PrismaClient["$transaction"] };
      const definition = { ...f.definition, mutate: async (...args: Parameters<typeof f.definition.mutate>) => {
        const result = await f.definition.mutate(...args); proxy.arm(false); return result;
      } };
      if (state === "authorized") await expect(executeGuarded(db as PrismaClient, definition, "ack-auth", { value: 0 })).resolves.toMatchObject({ current: { exists: true } });
      else {
        const error = await executeGuarded(db as PrismaClient, definition, "ack-auth", { value: 0 }).catch((e: unknown) => e);
        expect(error).not.toBeInstanceOf(UnknownCommit);
        expect(String(error)).toContain("FORBIDDEN");
      }
      expect(attempts).toBe(2); expect(proxy.dropped()).toBe(1);
      expect((await f.db.c.query('SELECT count(*)::int n FROM "StockAdjustment"')).rows[0].n).toBe(1);
      expect((await f.db.c.query('SELECT count(*)::int n FROM "MutationReceipt" WHERE command=\'Fixture.v1\'')).rows[0].n).toBe(1);
      expect((await f.db.c.query('SELECT count(*)::int n FROM "Outbox"')).rows[0].n).toBe(1);
    } finally { await f.close(); await proxy.close(); }
  });
}

for (const drift of ["retarget", "disabled", "missing", "statement", "events", "fresh", "effect", "lifecycle"] as const) {
  it(`TL-CR03 provisioning rejects trigger drift: ${drift}`, async () => {
    const f = await runtimeFixture();
    try {
      if (drift === "disabled") await f.db.c.query('ALTER TABLE "Listing" DISABLE TRIGGER guard_admit');
      else if (drift === "missing") await f.db.c.query('DROP TRIGGER guard_admit ON "Listing"');
      else if (drift === "fresh") await f.db.c.query('DROP TRIGGER guard_fresh_receipt ON "MutationReceipt"');
      else if (drift === "effect") await f.db.c.query('ALTER TABLE "Outbox" DISABLE TRIGGER guard_effect');
      else if (drift === "lifecycle") await f.db.c.query(`ALTER TABLE "${f.db.schema}_guard".context DISABLE TRIGGER guard_lifecycle`);
      else {
        await f.db.c.query('DROP TRIGGER guard_admit ON "Listing"');
        const target = drift === "retarget" ? "effect_v1" : "admit_v1";
        await f.db.c.query(`CREATE TRIGGER guard_admit BEFORE ${drift === "events" ? "UPDATE" : "INSERT OR UPDATE OR DELETE"} ON "Listing" FOR EACH ${drift === "statement" ? "STATEMENT" : "ROW"} EXECUTE FUNCTION "${f.db.schema}_guard".${target}()`);
      }
      await expect(provisionGuardOwner(f.db.c, f.db.schema, f.guard)).rejects.toThrow("GUARD_TRIGGER_DRIFT");
    } finally { await f.close(); }
  });
}
