import { randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import pg from "pg";
export async function database() {
  const c = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL }); await c.connect();
  const schema = `test_${randomUUID().replaceAll("-", "")}`;
  await c.query(`CREATE SCHEMA "${schema}"`); await c.query(`SET search_path TO "${schema}"`);
  for (const migration of (await readdir("prisma/migrations")).sort()) {
    if (migration.includes(".")) continue;
    await c.query(await readFile(`prisma/migrations/${migration}/migration.sql`, "utf8"));
  }
  return { c, schema, close: async () => { await c.query("ROLLBACK"); await c.query(`DROP SCHEMA "${schema}" CASCADE`); await c.end(); } };
}
export async function seed(c: pg.Client) {
  const ids = { seller: randomUUID(), buyer: randomUUID(), variant: randomUUID(), card: randomUUID(), printing: randomUUID(),
    lot: randomUUID(), listing: randomUUID(), reservation: randomUUID(), revision: randomUUID(), allocation: randomUUID(),
    principal: randomUUID(), receipt: randomUUID() };
  await c.query("BEGIN");
  await c.query('INSERT INTO "User"(id) VALUES ($1),($2)', [ids.seller, ids.buyer]);
  await c.query('INSERT INTO "MutationPrincipal" VALUES ($1,\'USER\',$2,NULL)', [ids.principal,ids.seller]);
  await c.query('INSERT INTO "MutationReceipt"(id,principal_id,command,client_key,payload_hash,resource_kind,resource_id,result_version,outcome) VALUES ($1,$2,\'Reserve.v1\',\'fixture\',$3,\'Reservation\',$4,0,\'ACCEPTED\')', [ids.receipt,ids.principal,"a".repeat(64),ids.reservation]);
  await c.query('INSERT INTO "Card"(id,game_code,name) VALUES ($1,\'MTG\',\'fixture\')', [ids.card]);
  await c.query('INSERT INTO "Printing"(id,card_id,set_code,collector_number,language) VALUES ($1,$2,\'SET\',\'01a\',\'en\')', [ids.printing,ids.card]);
  await c.query('INSERT INTO "Variant" VALUES ($1,$2,\'NORMAL\',\'en\')', [ids.variant,ids.printing]);
  await c.query('INSERT INTO "StockVersion" VALUES ($1,$3,0),($2,$3,0)', [ids.seller,ids.buyer,ids.variant]);
  await c.query('INSERT INTO "Lot"(id,user_id,variant_id,condition,quantity,unit_cost_cents,cost_provenance,acquired_at,fifo_tie_id) VALUES ($1,$2,$3,\'NM\',5,100,\'RECORDED\',now(),$1)', [ids.lot,ids.seller,ids.variant]);
  await c.query('INSERT INTO "Listing"(id,seller_id,variant_id,condition,quantity,unit_price_cents,status) VALUES ($1,$2,$3,\'NM\',0,150,\'ACTIVE\')', [ids.listing,ids.seller,ids.variant]);
  await c.query('INSERT INTO "Reservation"(id,listing_id,buyer_id,seller_id,variant_id,condition,quantity,agreed_unit_price_cents,status,sold_at,due_at,original_revision_id,current_revision_id,created_receipt_id) VALUES ($1,$2,$3,$4,$5,\'NM\',2,150,\'PENDING\',now(),now()+interval \'720 hours\',$6,$6,$7)', [ids.reservation,ids.listing,ids.buyer,ids.seller,ids.variant,ids.revision,ids.receipt]);
  await c.query('INSERT INTO "ReservationRevision"(id,reservation_id,revision_no,quantity,agreed_unit_price_cents,effective_cost_total_cents,recorded_quantity,defaulted_quantity,actor_id,cause) VALUES ($1,$2,1,2,150,200,2,0,$3,\'RESERVE\')', [ids.revision,ids.reservation,ids.seller]);
  await c.query('INSERT INTO "ReservationAllocation" VALUES ($1,$2,$3,$4,$5,$6,\'NM\',1,2,100,\'RECORDED\',100,false,0,0)', [ids.allocation,ids.reservation,ids.revision,ids.lot,ids.seller,ids.variant]);
  await c.query("COMMIT"); return ids;
}
