import type { Tx } from "../../../src/server/transactions/locks";
import type { runtimeFixture } from "./runtime-fixture";
import { completionFixture } from "../schema/completion-fixture";
export function completeDefinition(f: Awaited<ReturnType<typeof runtimeFixture>>) {
  return { ...f.definition, command:"CompleteFixture.v1",
    discover:async()=>({kind:"COMPLETE" as const,seller:f.ids.seller,buyer:f.ids.buyer,variant:f.ids.variant,listing_ids:[f.ids.listing],reservation_ids:[f.ids.reservation],lot_ids:[f.ids.lot]}),
    mutate:async(tx:Tx,id:string)=>{
      await completionFixture({query:(sql,params)=>tx.$executeRawUnsafe(sql,...params)},f.ids,undefined,id);
      await tx.$executeRawUnsafe('UPDATE "StockVersion" SET version=version+1 WHERE variant_id=$1::uuid',f.ids.variant);
      await tx.$executeRawUnsafe('INSERT INTO "Outbox" VALUES ($1::uuid,\'Completed\',\'{}\',\'Reservation\',$2::uuid,0,\'PENDING\',0)',id,f.ids.reservation);
      return {resource_kind:"Reservation",resource_id:f.ids.reservation,result_version:1,outcome:"COMPLETED"};
    },
    project:async(tx:Tx)=>{
      const rows=await tx.$queryRawUnsafe<{status:string}[]>('SELECT status FROM "Reservation" WHERE id=$1::uuid',f.ids.reservation);
      return {status:rows[0]!.status};
    },
  };
}
