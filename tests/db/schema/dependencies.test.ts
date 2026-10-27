import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { database, seed } from "./fixtures";
import { completionFixture } from "./completion-fixture";

it.each([
  ['UPDATE "Lot" SET condition=\'LP\'',"lot identity"],
  ['UPDATE "Listing" SET condition=\'LP\'',"listing reservation composite"],
  ['DELETE FROM "Listing"',"listing delete referenced"],
  ['DELETE FROM "Reservation"',"reservation delete referenced"],
  ['DELETE FROM "ReservationRevision"',"revision delete"],
  ['UPDATE "Reservation" SET original_revision_id=gen_random_uuid()',"original pointer"],
  ['UPDATE "Reservation" SET current_revision_id=gen_random_uuid()',"current successor"],
  ['UPDATE "Lot" SET quantity=-1',"quantity lower bound"],
  ['UPDATE "Lot" SET quantity=1000001',"quantity upper bound"],
  ['UPDATE "Lot" SET unit_cost_cents=NULL,cost_provenance=\'RECORDED_ZERO\'',"null recorded zero"],
  ['UPDATE "Lot" SET unit_cost_cents=0,cost_provenance=\'RECORDED\'',"positive recorded"],
  ['UPDATE "Listing" SET unit_price_cents=-1',"negative price"],
  ['UPDATE "Listing" SET currency=\'EUR\'',"USD-only sale"],
  ['UPDATE "Listing" SET quantity=1,status=\'CLOSED\'',"closed offer"],
  ['INSERT INTO "MutationPrincipal" VALUES (gen_random_uuid(),\'WORKER\',NULL,NULL)',"worker null allowlist"],
  ['INSERT INTO "MutationPrincipal" VALUES (gen_random_uuid(),\'WORKER\',NULL,\'untrusted.v1\')',"worker allowlist"],
  ['INSERT INTO "ReservationRevision" SELECT gen_random_uuid(),reservation_id,2,quantity,agreed_unit_price_cents,effective_cost_total_cents,recorded_quantity,defaulted_quantity,actor_id,cause,id,NULL,now() FROM "ReservationRevision"',"new revision requires complete allocations"],
  ['INSERT INTO "ReservationAllocation" SELECT gen_random_uuid(),reservation_id,revision_id,lot_id,seller_id,variant_id,\'LP\',2,1,100,\'RECORDED\',100,false,0,0 FROM "ReservationAllocation"',"allocation composite condition"],
  ['INSERT INTO "ReservationAllocation" SELECT gen_random_uuid(),reservation_id,revision_id,lot_id,seller_id,variant_id,condition,2,1,NULL,\'UNKNOWN\',0,false,0,0 FROM "ReservationAllocation"',"allocation default flag"],
  ['INSERT INTO "SourceIdentity" SELECT \'POKEMON\',\'fixture\',\'opaque-01\',\'VARIANT\',id FROM "Variant"',"cross-game mapping"],
  ['INSERT INTO "SourceIdentity" VALUES (\'MTG\',\'fixture\',\'000opaque\',\'CARD\',gen_random_uuid())',"unresolved mapping"],
])("rejects direct invalid dependency SQL %s (%s)", async (sql) => {
  const f = await database();
  try {
    await seed(f.c); await f.c.query("BEGIN");
    await expect((async () => {await f.c.query(sql);await f.c.query("COMMIT");})()).rejects.toThrow();
    await f.c.query("ROLLBACK");
  } finally {await f.close();}
});
it.each(["ReservationRevision","ReservationAllocation","Transfer","SaleAllocation","LedgerEntry","CostCorrection","FinancialCorrection","StockAdjustment","StockAdjustmentAllocation","MutationReceipt"])("both UPDATE and DELETE preserve immutable %s", async (table) => {
  const f = await database();
  try {
    const ids = await seed(f.c); await f.c.query("BEGIN");
    const b = await completionFixture(f.c,ids);
    const cost = randomUUID();const financial = randomUUID();const adjustment = randomUUID();
    for (const [receipt,kind] of [[cost,"CostCorrection"],[financial,"FinancialCorrection"],[adjustment,"StockAdjustment"]]) {
      await f.c.query('INSERT INTO "MutationReceipt"(id,principal_id,command,client_key,payload_hash,resource_kind,resource_id,result_version,outcome) VALUES ($1,$2,\'AuditFixture.v1\',$3,$4,$5,$1,1,\'ACCEPTED\')',[receipt,ids.principal,receipt,"d".repeat(64),kind]);
    }
    await f.c.query('INSERT INTO "CostCorrection"(id,lot_id,before_cents,after_cents,before_provenance,after_provenance,prior_cost_version,reason,actor_id,created_receipt_id) VALUES ($1,$2,100,101,\'RECORDED\',\'RECORDED\',0,\'fixture\',$3,$1)',[cost,ids.lot,ids.seller]);
    await f.c.query('INSERT INTO "FinancialCorrection"(id,ledger_entry_id,before,after,reason,actor_id,created_receipt_id) VALUES ($1,$2,\'{}\',\'{}\',\'fixture\',$3,$1)',[financial,b.ledger,ids.seller]);
    await f.c.query('INSERT INTO "StockAdjustment"(id,user_id,kind,reason,actor_id,created_receipt_id) VALUES ($1,$2,\'REMOVE\',\'fixture\',$2,$1)',[adjustment,ids.seller]);
    await f.c.query('INSERT INTO "StockAdjustmentAllocation" VALUES ($1,$2,$3,\'NM\',1,100,\'RECORDED\')',[adjustment,ids.lot,ids.variant]);
    await f.c.query("COMMIT");
    const field = table === "StockAdjustmentAllocation" ? "quantity" : "id";
    for (const sql of [`UPDATE "${table}" SET ${field}=${field}`,`DELETE FROM "${table}"`]) {
      await f.c.query("BEGIN"); await expect(f.c.query(sql)).rejects.toMatchObject({code:"23514"}); await f.c.query("ROLLBACK");
    }
  } finally {await f.close();}
});
it.each(["Card","Printing","Variant"])("reverse mapping guards reject changing/deleting target %s", async (table) => {
  const f = await database();
  try {
    const card = randomUUID();const printing = randomUUID();const variant = randomUUID();
    await f.c.query('INSERT INTO "Card"(id,game_code,name) VALUES ($1,\'MTG\',\'unowned\')',[card]);
    await f.c.query('INSERT INTO "Printing"(id,card_id,set_code,collector_number,language) VALUES ($1,$2,\'SET\',\'000a\',\'en\')',[printing,card]);
    await f.c.query('INSERT INTO "Variant" VALUES ($1,$2,\'NORMAL\',\'en\')',[variant,printing]);
    await f.c.query('INSERT INTO "SourceIdentity" VALUES (\'MTG\',\'fixture\',\'opaque000a\',\'VARIANT\',$1)',[variant]);
    await f.c.query("BEGIN");
    const sql = table === "Card" ? 'UPDATE "Card" SET game_code=\'POKEMON\'' : `DELETE FROM "${table}"`;
    await expect((async () => {await f.c.query(sql);await f.c.query("COMMIT");})()).rejects.toThrow();
    await f.c.query("ROLLBACK");
  } finally {await f.close();}
});
