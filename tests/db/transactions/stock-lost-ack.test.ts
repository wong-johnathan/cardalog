import { expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { executeGuarded, UnknownCommit } from "../../../src/server/transactions/kernel";
import type { Tx } from "../../../src/server/transactions/locks";
import { runtimeFixture } from "./runtime-fixture";
import { commitAckProxy } from "./commit-proxy";
import { completionFixture } from "../schema/completion-fixture";

it.each([false, true])("consuming completion loses actual COMMIT ACK, recovers same key exactly once (primary unavailable=%s)", async (unavailable) => {
  const proxy = await commitAckProxy(process.env.TEST_DATABASE_URL!);
  const f = await runtimeFixture({connectionString:proxy.url});
  try {
    const before = (await f.db.c.query('SELECT sold_at,due_at,original_revision_id,current_revision_id FROM "Reservation"')).rows;
    let mutations = 0;
    const definition = { ...f.definition, command: "CompletionFault.v1",
      discover: async () => ({ kind: "COMPLETE" as const, seller: f.ids.seller, buyer: f.ids.buyer, variant: f.ids.variant, listing_ids: [f.ids.listing], reservation_ids: [f.ids.reservation], lot_ids: [f.ids.lot] }),
      mutate: async (tx: Tx, receipt: string) => {
        mutations++;
        await completionFixture({ query: (sql, params) => tx.$executeRawUnsafe(sql, ...params) }, f.ids, undefined, receipt);
        await tx.$executeRawUnsafe('UPDATE "StockVersion" SET version=version+1 WHERE variant_id=$1::uuid', f.ids.variant);
        await tx.$executeRawUnsafe('INSERT INTO "Outbox" VALUES ($1::uuid,\'Completed\',\'{}\',\'Reservation\',$2::uuid,0,\'PENDING\',0)', receipt, f.ids.reservation);
        proxy.arm(unavailable);
        return { resource_kind: "Reservation", resource_id: f.ids.reservation, result_version: 1, outcome: "COMPLETED" };
      },
      project: async (tx: Tx) => {
        const rows = await tx.$queryRawUnsafe<{ status: string; transfers: number; acquisitions: number; sales: number; ledgers: number }[]>(`SELECT r.status,
          (SELECT count(*)::int FROM "Transfer" t WHERE t.reservation_id=r.id) transfers,
          (SELECT count(*)::int FROM "Lot" l JOIN "Transfer" t ON t.id=l.source_tx_id WHERE t.reservation_id=r.id) acquisitions,
          (SELECT count(*)::int FROM "SaleAllocation" s JOIN "Transfer" t ON t.id=s.transfer_id WHERE t.reservation_id=r.id) sales,
          (SELECT count(*)::int FROM "LedgerEntry" e WHERE e.reservation_id=r.id) ledgers
          FROM "Reservation" r WHERE r.id=$1::uuid`, f.ids.reservation);
        if (rows.length !== 1 || rows[0]!.status !== "COMPLETED" || [rows[0]!.transfers, rows[0]!.acquisitions, rows[0]!.sales, rows[0]!.ledgers].some((n) => n !== 1)) throw new Error("business reconciliation failed");
        return { status: rows[0]!.status }; // No seller evidence in projected outcome.
      },
    };
    let receipt: string;
    if (unavailable) {
      await expect(executeGuarded(f.runtime, definition, "stock-lost-ack", { value: 0 })).rejects.toBeInstanceOf(UnknownCommit);
      receipt = (await f.db.c.query('SELECT id FROM "MutationReceipt" WHERE command=\'CompletionFault.v1\'')).rows[0].id;
      proxy.restore();
    } else receipt = (await executeGuarded(f.runtime, definition, "stock-lost-ack", { value: 0 })).receipt_id;
    expect(proxy.dropped()).toBe(1);
    const recovered = await executeGuarded(f.runtime, { ...definition, validateNew: async () => { throw new Error("PREVIEW_STALE"); } }, "stock-lost-ack", { value: 0 });
    expect(recovered.receipt_id).toBe(receipt);
    expect(recovered.current).toEqual({ status: "COMPLETED" });
    expect(mutations).toBe(1);
    expect((await f.db.c.query('SELECT quantity FROM "Lot" WHERE id=$1', [f.ids.lot])).rows[0].quantity).toBe(3);
    expect((await f.db.c.query('SELECT quantity,unit_cost_cents::text FROM "Lot" WHERE source_tx_id IS NOT NULL')).rows).toEqual([{ quantity: 2, unit_cost_cents: "150" }]);
    expect((await f.db.c.query('SELECT version FROM "StockVersion" ORDER BY user_id')).rows).toEqual([{ version: 1 }, { version: 1 }]);
    expect((await f.db.c.query('SELECT sold_at,due_at,original_revision_id,current_revision_id FROM "Reservation"')).rows).toEqual(before);
    for (const table of ["Transfer", "SaleAllocation", "LedgerEntry", "Outbox"]) expect((await f.db.c.query(`SELECT count(*)::int n FROM "${table}"`)).rows[0].n).toBe(1);
    expect((await f.db.c.query('SELECT count(*)::int n FROM "MutationReceipt" WHERE command=\'CompletionFault.v1\'')).rows[0].n).toBe(1);
  } finally { await f.close(); await proxy.close(); }
});
