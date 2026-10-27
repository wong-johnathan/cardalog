import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { database, seed } from "./fixtures";
import { completionFixture } from "./completion-fixture";

it.each(["receipt","transfer","sale","ledger","buyer","terminal"])("rejects missing terminal %s and rolls back entire bundle", async (omit) => {
  const f = await database();
  try {
    const ids = await seed(f.c); await f.c.query("BEGIN");
    await expect((async () => {await completionFixture(f.c,ids,omit);await f.c.query("COMMIT");})()).rejects.toThrow();
    await f.c.query("ROLLBACK");
    expect((await f.c.query('SELECT status FROM "Reservation"')).rows[0].status).toBe("PENDING");
    expect((await f.c.query('SELECT quantity FROM "Lot"')).rows[0].quantity).toBe(5);
    for (const table of ["Transfer","SaleAllocation","LedgerEntry"]) expect((await f.c.query(`SELECT count(*)::int n FROM "${table}"`)).rows[0].n).toBe(0);
  } finally {await f.close();}
});
it("commits exact terminal bundle, then buyer remaining cost/removal changes do not rewrite original transfer or seller ledger", async () => {
  const f = await database();
  try {
    const ids = await seed(f.c); await f.c.query("BEGIN");
    const bundle = await completionFixture(f.c,ids); await f.c.query("COMMIT");
    expect((await f.c.query('SELECT quantity FROM "Lot" WHERE id=$1',[ids.lot])).rows[0].quantity).toBe(3);
    const receipt = randomUUID();
    await f.c.query("BEGIN");
    await f.c.query('INSERT INTO "MutationReceipt"(id,principal_id,command,client_key,payload_hash,resource_kind,resource_id,result_version,outcome) VALUES ($1,$2,\'CorrectionFixture.v1\',\'cost\',$3,\'CostCorrection\',$1,1,\'ACCEPTED\')',[receipt,ids.principal,"c".repeat(64)]);
    await f.c.query('INSERT INTO "CostCorrection"(id,lot_id,before_cents,after_cents,before_provenance,after_provenance,prior_cost_version,reason,actor_id,created_receipt_id) VALUES ($1,$2,150,0,\'RECORDED\',\'RECORDED_ZERO\',0,\'fixture\',$3,$1)',[receipt,bundle.buyerLot,ids.buyer]);
    await f.c.query('UPDATE "Lot" SET quantity=0,unit_cost_cents=0,cost_provenance=\'RECORDED_ZERO\',cost_version=1,version=1 WHERE id=$1',[bundle.buyerLot]);
    await f.c.query("COMMIT");
    expect((await f.c.query('SELECT buyer_cost_cents::text FROM "Transfer"')).rows[0].buyer_cost_cents).toBe("150");
    expect((await f.c.query('SELECT proceeds_cents::text,cost_cents::text,gross_cents::text FROM "LedgerEntry"')).rows).toEqual([{proceeds_cents:"300",cost_cents:"200",gross_cents:"100"}]);
  } finally {await f.close();}
});
it.each([
  ["Transfer", "UPDATE \"Transfer\" SET quantity=3"],
  ["SaleAllocation", "DELETE FROM \"SaleAllocation\""],
  ["LedgerEntry", "UPDATE \"LedgerEntry\" SET proceeds_cents=301,gross_cents=101"],
  ["buyer Lot", "DELETE FROM \"Lot\" WHERE source_tx_id IS NOT NULL"],
  ["terminal Reservation", "UPDATE \"Reservation\" SET status='CANCELLED',completed_at=NULL,completed_cause=NULL"],
])("rejects changed/deleted %s dependency of a completed bundle", async (_name,sql) => {
  const f = await database();
  try {
    const ids = await seed(f.c); await f.c.query("BEGIN"); await completionFixture(f.c,ids);await f.c.query("COMMIT");
    await f.c.query("BEGIN");
    await expect((async () => {await f.c.query(sql);await f.c.query("COMMIT");})()).rejects.toThrow();
    await f.c.query("ROLLBACK");
  } finally {await f.close();}
});
it("current quantity uses a successor while original snapshot remains immutable and is not double-counted", async () => {
  const f = await database();
  try {
    const ids = await seed(f.c); const next = randomUUID();
    await f.c.query("BEGIN");
    await f.c.query('INSERT INTO "ReservationRevision"(id,reservation_id,revision_no,quantity,agreed_unit_price_cents,effective_cost_total_cents,recorded_quantity,defaulted_quantity,actor_id,cause,prior_revision_id) VALUES ($1,$2,2,1,150,100,1,0,$3,\'ADJUST\',$4)',[next,ids.reservation,ids.seller,ids.revision]);
    await f.c.query('INSERT INTO "ReservationAllocation" SELECT $1,reservation_id,$2,lot_id,seller_id,variant_id,condition,1,1,source_unit_cost_cents,cost_provenance,effective_unit_cost_cents,defaulted,lot_cost_version,lot_version_at_accept FROM "ReservationAllocation" WHERE id=$3',[randomUUID(),next,ids.allocation]);
    await f.c.query('UPDATE "Reservation" SET current_revision_id=$1,quantity=1,version=1',[next]);
    await f.c.query('UPDATE "Listing" SET quantity=4');
    await f.c.query("COMMIT");
    expect((await f.c.query('SELECT quantity FROM "ReservationRevision" ORDER BY revision_no')).rows).toEqual([{quantity:2},{quantity:1}]);
    expect((await f.c.query('SELECT original_revision_id,current_revision_id FROM "Reservation"')).rows).toEqual([{original_revision_id:ids.revision,current_revision_id:next}]);
  } finally {await f.close();}
});
