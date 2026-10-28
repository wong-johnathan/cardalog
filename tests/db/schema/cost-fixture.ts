import { randomUUID } from "node:crypto";
import type pg from "pg";
import type { SeedIds } from "./completion-fixture";

// Test-only acceptance of one cost correction across every submitted pending deal.
// It is intentionally not a B4 service or an authorization/preview implementation.
export async function acceptedCostFixture(c: pg.Client, deals: SeedIds[], cents: number) {
  const first = deals[0]!; const correction = randomUUID();
  await c.query('INSERT INTO "MutationReceipt"(id,principal_id,command,client_key,payload_hash,resource_kind,resource_id,result_version,outcome) VALUES ($1::uuid,$2,\'ReconcileFixture.v1\',$1::uuid::text,$3,\'CostCorrection\',$1::uuid,1,\'ACCEPTED\')', [correction, first.principal, "d".repeat(64)]);
  await c.query('INSERT INTO "CostCorrection"(id,lot_id,before_cents,after_cents,before_provenance,after_provenance,prior_cost_version,reason,actor_id,created_receipt_id) VALUES ($1,$2,100,$3,\'RECORDED\',\'RECORDED\',0,\'accepted fixture\',$4,$1)', [correction, first.lot, cents, first.seller]);
  await c.query('UPDATE "Lot" SET unit_cost_cents=$1,cost_version=1 WHERE id=$2', [cents, first.lot]);
  const successors: SeedIds[] = [];
  for (const ids of deals) {
    const revision = randomUUID(); const allocation = randomUUID();
    await c.query('INSERT INTO "ReservationRevision"(id,reservation_id,revision_no,quantity,agreed_unit_price_cents,effective_cost_total_cents,recorded_quantity,defaulted_quantity,actor_id,cause,prior_revision_id,cost_correction_id) SELECT $1,reservation_id,2,quantity,agreed_unit_price_cents,quantity*$2,recorded_quantity,defaulted_quantity,actor_id,\'COST_RECONCILE\',id,$3 FROM "ReservationRevision" WHERE id=$4', [revision, cents, correction, ids.revision]);
    await c.query('INSERT INTO "ReservationAllocation" SELECT $1,reservation_id,$2,lot_id,seller_id,variant_id,condition,ordinal,quantity,$3,\'RECORDED\',$3,false,1,lot_version_at_accept FROM "ReservationAllocation" WHERE id=$4', [allocation, revision, cents, ids.allocation]);
    await c.query('UPDATE "Reservation" SET current_revision_id=$1,version=version+1 WHERE id=$2', [revision, ids.reservation]);
    successors.push({ ...ids, revision, allocation });
  }
  return successors;
}

export async function anotherDealFixture(c: pg.Client, source: SeedIds, seller: SeedIds["seller"], buyer: SeedIds["buyer"], lot: SeedIds["lot"], unitPrice = 150, unitCost = 100): Promise<SeedIds> {
  const ids = { ...source, seller, buyer, lot, listing: randomUUID(), reservation: randomUUID(), revision: randomUUID(), allocation: randomUUID(), receipt: randomUUID() };
  await c.query('INSERT INTO "MutationReceipt"(id,principal_id,command,client_key,payload_hash,resource_kind,resource_id,result_version,outcome) VALUES ($1::uuid,$2,\'ReserveFixture.v1\',$1::uuid::text,$3,\'Reservation\',$4,0,\'ACCEPTED\')', [ids.receipt, ids.principal, "e".repeat(64), ids.reservation]);
  await c.query('INSERT INTO "Listing"(id,seller_id,variant_id,condition,quantity,unit_price_cents,status) VALUES ($1,$2,$3,\'NM\',0,$4,\'ACTIVE\')', [ids.listing, seller, ids.variant, unitPrice]);
  await c.query('INSERT INTO "Reservation"(id,listing_id,buyer_id,seller_id,variant_id,condition,quantity,agreed_unit_price_cents,status,sold_at,due_at,original_revision_id,current_revision_id,created_receipt_id) VALUES ($1,$2,$3,$4,$5,\'NM\',2,$6,\'PENDING\',now(),now()+interval \'720 hours\',$7,$7,$8)', [ids.reservation, ids.listing, buyer, seller, ids.variant, unitPrice, ids.revision, ids.receipt]);
  await c.query('INSERT INTO "ReservationRevision"(id,reservation_id,revision_no,quantity,agreed_unit_price_cents,effective_cost_total_cents,recorded_quantity,defaulted_quantity,actor_id,cause) VALUES ($1,$2,1,2,$3,$4,2,0,$5,\'RESERVE\')', [ids.revision, ids.reservation, unitPrice, 2 * unitCost, seller]);
  await c.query('INSERT INTO "ReservationAllocation" SELECT $1,$2,$3,id,user_id,variant_id,condition,1,2,unit_cost_cents,cost_provenance,unit_cost_cents,false,cost_version,version FROM "Lot" WHERE id=$4', [ids.allocation, ids.reservation, ids.revision, lot]);
  return ids;
}
