import { randomUUID } from "node:crypto";

import type { seed } from "./fixtures";
export type SeedIds = Awaited<ReturnType<typeof seed>>;
// Test-only full terminal bundle; never imported into production domain services.
export async function completionFixture(c: {query: (sql: string, params: unknown[]) => Promise<unknown>}, ids: SeedIds, omit?: string, receiptId?: string, interruptAfter?: string) {
  const effect = receiptId ?? randomUUID(); const buyerLot = randomUUID(); const ledger = randomUUID();
  const statements: [string,string,unknown[]][] = [
    ["receipt",'INSERT INTO "MutationReceipt"(id,principal_id,command,client_key,payload_hash,resource_kind,resource_id,result_version,outcome) VALUES ($1,$2,\'CompleteFixture.v1\',\'complete-fixture\',$3,\'Reservation\',$4,1,\'COMPLETED\')',[effect,ids.principal,"b".repeat(64),ids.reservation]],
    ["processing",'UPDATE "Reservation" SET status=\'PROCESSING\' WHERE id=$1',[ids.reservation]],
    ["consume",'UPDATE "Lot" SET quantity=quantity-2,version=version+1 WHERE id=$1',[ids.lot]],
    ["transfer",'INSERT INTO "Transfer"(id,reservation_id,reservation_revision_id,from_user_id,to_user_id,variant_id,condition,quantity,buyer_cost_cents,completed_cause,created_receipt_id) SELECT $1,id,current_revision_id,seller_id,buyer_id,variant_id,condition,quantity,agreed_unit_price_cents,\'BUYER\',$1 FROM "Reservation" WHERE id=$2',[effect,ids.reservation]],
    ["sale",'INSERT INTO "SaleAllocation" SELECT $1,$2,id,lot_id,variant_id,condition,quantity,source_unit_cost_cents,cost_provenance,effective_unit_cost_cents,defaulted FROM "ReservationAllocation" WHERE id=$3',[randomUUID(),effect,ids.allocation]],
    ["ledger",'INSERT INTO "LedgerEntry"(id,user_id,kind,variant_id,condition,quantity,proceeds_cents,cost_cents,gross_cents,reservation_id,transfer_id) SELECT $1,r.seller_id,\'SALE\',r.variant_id,r.condition,r.quantity,r.quantity*r.agreed_unit_price_cents,v.effective_cost_total_cents,r.quantity*r.agreed_unit_price_cents-v.effective_cost_total_cents,r.id,$2 FROM "Reservation" r JOIN "ReservationRevision" v ON v.id=r.current_revision_id WHERE r.id=$3',[ledger,effect,ids.reservation]],
    ["buyer",'INSERT INTO "Lot"(id,user_id,variant_id,condition,quantity,unit_cost_cents,cost_provenance,acquired_at,fifo_tie_id,source_tx_id) SELECT $1,to_user_id,variant_id,condition,quantity,buyer_cost_cents,CASE WHEN buyer_cost_cents=0 THEN \'RECORDED_ZERO\'::"CostProvenance" ELSE \'RECORDED\'::"CostProvenance" END,now(),$1,id FROM "Transfer" WHERE id=$2',[buyerLot,effect]],
    ["terminal",'UPDATE "Reservation" SET status=\'COMPLETED\',completed_at=now(),completed_cause=\'BUYER\',version=1 WHERE id=$1',[ids.reservation]],
  ];
  for (const [name,sql,params] of statements) if (name!==omit && !(name==="receipt" && receiptId)) {
    await c.query(sql,params);
    if (name===interruptAfter) throw new Error(`Injected fixture interruption after ${name}`);
  }
  return {effect,buyerLot,ledger};
}
