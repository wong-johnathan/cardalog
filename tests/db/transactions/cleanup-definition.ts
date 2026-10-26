import type { Tx } from "../../../src/server/transactions/locks";
import type { runtimeFixture } from "./runtime-fixture";

// Synchronous, exact per-deal foundation. No job claim/checkpoint or disable API.
export function cleanupDefinition(f:Awaited<ReturnType<typeof runtimeFixture>>,disabled:string) {
  return {...f.definition,command:'CleanupFixture.v1',
    identity:{kind:'WORKER' as const,service_name:'disable-cleanup.v1' as const,checkCapability:async()=>{}},
    discover:async()=>({kind:'DISABLE_CLEANUP' as const,disabled,seller:f.ids.seller,buyer:f.ids.buyer,variant:f.ids.variant,listing_ids:[f.ids.listing],reservation_ids:[f.ids.reservation],lot_ids:[f.ids.lot]}),
    mutate:async(tx:Tx,id:string)=>{
      const rows=await tx.$queryRawUnsafe<{version:number}[]>(`UPDATE "Reservation" SET status='CANCELLED',cancellation_reason='DISABLED_PARTY',version=version+1 WHERE id=$1::uuid AND status='PENDING' RETURNING version`,f.ids.reservation);
      await tx.$executeRawUnsafe(`UPDATE "StockVersion" SET version=version+1 WHERE user_id=$1::uuid AND variant_id=$2::uuid`,f.ids.seller,f.ids.variant);
      await tx.$executeRawUnsafe(`INSERT INTO "Outbox" VALUES ($1::uuid,'Cancelled','{}','Reservation',$2::uuid,0,'PENDING',0)`,id,f.ids.reservation);
      return {resource_kind:'Reservation',resource_id:f.ids.reservation,result_version:rows[0]!.version,outcome:'CANCELLED'};
    },project:async()=>({cancelled:true})};
}
