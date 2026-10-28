
import { expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { executeGuarded } from "../../../src/server/transactions/kernel";
import type { Tx } from "../../../src/server/transactions/locks";
import { runtimeFixture } from "./runtime-fixture";
import { completionFixture } from "../schema/completion-fixture";

it("K08 two principal/command/key scopes race through the guarded kernel but commit only one complete business bundle", async () => {
  const f = await runtimeFixture();
  try {
    const claim=(await f.a.query('SELECT * FROM claim_job_v1($1,$2,60)',["auto-transfer",f.ids.reservation])).rows[0];
    let transfers = 0;
    const definition = {...f.definition,
      discover:async () => ({kind:"COMPLETE" as const,seller:f.ids.seller,buyer:f.ids.buyer,variant:f.ids.variant,listing_ids:[f.ids.listing],reservation_ids:[f.ids.reservation],lot_ids:[f.ids.lot]}),
      mutate:async (tx: Tx, receipt: string) => {
        const rows = await tx.$queryRawUnsafe<{status:string}[]>('SELECT status FROM "Reservation" WHERE id=$1::uuid',f.ids.reservation);
        if (!rows[0]) throw new Error("Missing fixture reservation");
        if (rows[0].status === "PENDING") {
          await completionFixture({query:(sql,params) => tx.$executeRawUnsafe(sql,...params)},f.ids,undefined,receipt);
          await tx.$executeRawUnsafe('UPDATE "StockVersion" SET version=version+1 WHERE variant_id=$1::uuid',f.ids.variant);
          await tx.$executeRawUnsafe('INSERT INTO "Outbox" VALUES ($1::uuid,\'Completed\',\'{}\',\'Reservation\',$2::uuid,0,\'PENDING\',0)',receipt,f.ids.reservation);
          transfers++;
        }
        return {resource_kind:"Reservation",resource_id:f.ids.reservation,result_version:1,outcome:"COMPLETED"};
      },
      project:async (tx: Tx) => (await tx.$queryRawUnsafe<{status:string}[]>('SELECT status FROM "Reservation" WHERE id=$1::uuid',f.ids.reservation))[0],
    };
    const buyer = {...definition,command:"ConfirmFixture.v1",identity:{kind:"USER" as const,user_id:f.ids.buyer,session_id:f.buyerSession}};
    const worker = {...definition,command:"AutoFixture.v1",identity:{kind:"WORKER" as const,service_name:"auto-transfer.v1" as const,job:{id:claim.job_id,run_id:claim.run_id,fence:claim.fence},checkCapability:async () => {}}};
    const [a,b] = await Promise.all([executeGuarded(f.runtime,buyer,"confirm",{value:0}),executeGuarded(f.runtime,worker,"worker",{value:0})]);
    expect(a.receipt_id).not.toBe(b.receipt_id);
    expect(a.accepted.resource_id).toBe(b.accepted.resource_id);expect(transfers).toBe(1);
    for (const table of ["Transfer","SaleAllocation","LedgerEntry","Outbox"]) expect((await f.db.c.query(`SELECT count(*)::int n FROM "${table}"`)).rows[0].n).toBe(1);
    expect((await f.db.c.query('SELECT count(*)::int n FROM "Lot" WHERE source_tx_id IS NOT NULL')).rows[0].n).toBe(1);
    expect((await f.db.c.query('SELECT quantity FROM "Lot" WHERE id=$1',[f.ids.lot])).rows[0].quantity).toBe(3);
    expect((await executeGuarded(f.runtime,worker,"worker-new-key",{value:0})).accepted.resource_id).toBe(f.ids.reservation);
    expect(transfers).toBe(1);
  } finally {await f.close();}
});
