import { expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { executeGuarded } from "../../../src/server/transactions/kernel";
import type { Tx } from "../../../src/server/transactions/locks";
import { runtimeFixture } from "./runtime-fixture";
import { completionFixture } from "../schema/completion-fixture";

it.each(["processing","consume","transfer","sale","ledger","buyer","terminal"])("real kernel rolls back interrupted terminal fixture after %s", async (boundary) => {
  const f = await runtimeFixture();
  try {
    const before = (await f.db.c.query('SELECT status,original_revision_id,current_revision_id,sold_at,due_at FROM "Reservation"')).rows;
    let reached = false;
    const definition = {...f.definition,command:"CompleteFixture.v1",
      discover:async () => ({kind:"COMPLETE" as const,seller:f.ids.seller,buyer:f.ids.buyer,variant:f.ids.variant,listing_ids:[f.ids.listing],reservation_ids:[f.ids.reservation],lot_ids:[f.ids.lot]}),
      mutate:async (tx: Tx,receipt: string) => {
      try {
        await completionFixture({query:(sql,params) => tx.$executeRawUnsafe(sql,...params)},f.ids,undefined,receipt,boundary);
      } catch (error) {
        reached = error instanceof Error && error.message === `Injected fixture interruption after ${boundary}`;
        throw error;
      }
      throw new Error("unreachable");
    }};
    await expect(executeGuarded(f.runtime,definition,"terminal-interruption",{value:0})).rejects.toThrow(`Injected fixture interruption after ${boundary}`);
    expect(reached).toBe(true);
    expect((await f.db.c.query('SELECT status,original_revision_id,current_revision_id,sold_at,due_at FROM "Reservation"')).rows).toEqual(before);
    expect((await f.db.c.query('SELECT quantity FROM "Lot" WHERE id=$1',[f.ids.lot])).rows[0].quantity).toBe(5);
    expect((await f.db.c.query('SELECT count(*)::int n FROM "MutationReceipt" WHERE client_key=\'terminal-interruption\'')).rows[0].n).toBe(0);
    for (const table of ["Transfer","SaleAllocation","LedgerEntry","Outbox"]) expect((await f.db.c.query(`SELECT count(*)::int n FROM "${table}"`)).rows[0].n).toBe(0);
  } finally {await f.close();}
});
