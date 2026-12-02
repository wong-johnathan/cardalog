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
  // Migrator-only invariant fixtures deliberately exercise legacy SQL constraints
  // independently of runtime admission. Runtime fixtures MUST end the seed
  // phase and enable known installed gates BEFORE drift-checked provisioning;
  // provisioning never repairs disabled gates. Never grant this DDL to runtime.
  await c.query("BEGIN");
  for (const { tablename } of (await c.query('SELECT tablename FROM pg_tables WHERE schemaname=$1 AND tablename<>\'ProviderApproval\'', [schema])).rows) {
    await c.query(`ALTER TABLE "${schema}"."${tablename}" DISABLE TRIGGER guard_admit`);
  }
  await c.query('ALTER TABLE "MutationReceipt" DISABLE TRIGGER guard_fresh_receipt');
  await c.query("COMMIT");
  return { c, schema, close: async () => { await c.query("ROLLBACK"); await c.query(`DROP SCHEMA "${schema}" CASCADE`); await c.query(`DROP SCHEMA "${schema}_guard" CASCADE`); await c.query(`DROP SCHEMA "${schema}_jobs" CASCADE`); await c.end(); } };
}
export async function seed(c: pg.Client, shared?: {seller:ReturnType<typeof randomUUID>;principal:ReturnType<typeof randomUUID>;name:string}, cost: {cents:string|null;provenance:'UNKNOWN'|'RECORDED_ZERO'|'RECORDED'}={cents:'100',provenance:'RECORDED'}) {
  const ids = { seller: randomUUID(), buyer: randomUUID(), variant: randomUUID(), card: randomUUID(), printing: randomUUID(),
    lot: randomUUID(), listing: randomUUID(), reservation: randomUUID(), revision: randomUUID(), allocation: randomUUID(),
    principal: randomUUID(), receipt: randomUUID() };
  if(shared){ids.seller=shared.seller;ids.principal=shared.principal;}
  // Isolated migrator-only synthetic pre-guard history. PostgreSQL cannot ALTER
  // a table with pending deferred events, so bracket the seed transaction with
  // DDL transactions and restore in finally. Never use this on a runtime DB.
  const gates = (await c.query<{ table_name:string; trigger_name:string }>(`SELECT cl.relname table_name,t.tgname trigger_name FROM pg_trigger t
    JOIN pg_class cl ON cl.oid=t.tgrelid JOIN pg_namespace n ON n.oid=cl.relnamespace
    WHERE n.nspname=current_schema() AND t.tgname IN ('guard_admit','guard_fresh_receipt') AND t.tgenabled='O'`)).rows;
  if (gates.length) {
    await c.query("BEGIN");
    for (const gate of gates) await c.query(`ALTER TABLE "${gate.table_name}" DISABLE TRIGGER "${gate.trigger_name}"`);
    await c.query("COMMIT");
  }
  await c.query("BEGIN");
  try {
  if(shared)await c.query('INSERT INTO "User"(id) VALUES ($1)',[ids.buyer]);
  else {
    await c.query('INSERT INTO "User"(id) VALUES ($1),($2)', [ids.seller, ids.buyer]);
    await c.query('INSERT INTO "MutationPrincipal" VALUES ($1,\'USER\',$2,NULL)', [ids.principal,ids.seller]);
  }
  await c.query('INSERT INTO "MutationReceipt"(id,principal_id,command,client_key,payload_hash,resource_kind,resource_id,result_version,outcome) VALUES ($1,$2,\'Reserve.v1\',$5,$3,\'Reservation\',$4,0,\'ACCEPTED\')', [ids.receipt,ids.principal,"a".repeat(64),ids.reservation,shared?.name??'fixture']);
  await c.query('INSERT INTO "Card"(id,game_code,name) VALUES ($1,\'MTG\',$2)', [ids.card,shared?.name??'fixture']);
  await c.query('INSERT INTO "Printing"(id,card_id,set_code,collector_number,language) VALUES ($1,$2,\'SET\',\'01a\',\'en\')', [ids.printing,ids.card]);
  await c.query('INSERT INTO "Variant" VALUES ($1,$2,\'NORMAL\',\'en\')', [ids.variant,ids.printing]);
  await c.query('INSERT INTO "StockVersion" VALUES ($1,$3,0),($2,$3,0)', [ids.seller,ids.buyer,ids.variant]);
  await c.query('INSERT INTO "Lot"(id,user_id,variant_id,condition,quantity,unit_cost_cents,cost_provenance,acquired_at,fifo_tie_id) VALUES ($1,$2,$3,\'NM\',5,$4,$5,now(),$1)', [ids.lot,ids.seller,ids.variant,cost.cents,cost.provenance]);
  await c.query('INSERT INTO "Listing"(id,seller_id,variant_id,condition,quantity,unit_price_cents,status) VALUES ($1,$2,$3,\'NM\',0,150,\'ACTIVE\')', [ids.listing,ids.seller,ids.variant]);
  await c.query('INSERT INTO "Reservation"(id,listing_id,buyer_id,seller_id,variant_id,condition,quantity,agreed_unit_price_cents,status,sold_at,due_at,original_revision_id,current_revision_id,created_receipt_id) VALUES ($1,$2,$3,$4,$5,\'NM\',2,150,\'PENDING\',now(),now()+interval \'720 hours\',$6,$6,$7)', [ids.reservation,ids.listing,ids.buyer,ids.seller,ids.variant,ids.revision,ids.receipt]);
  await c.query('INSERT INTO "ReservationRevision"(id,reservation_id,revision_no,quantity,agreed_unit_price_cents,effective_cost_total_cents,recorded_quantity,defaulted_quantity,actor_id,cause) VALUES ($1,$2,1,2,150,2*coalesce($4::bigint,0),CASE WHEN $4::bigint IS NULL THEN 0 ELSE 2 END,CASE WHEN $4::bigint IS NULL THEN 2 ELSE 0 END,$3,\'RESERVE\')', [ids.revision,ids.reservation,ids.seller,cost.cents]);
  await c.query('INSERT INTO "ReservationAllocation" VALUES ($1,$2,$3,$4,$5,$6,\'NM\',1,2,$7,$8,coalesce($7::bigint,0),$7::bigint IS NULL,0,0)', [ids.allocation,ids.reservation,ids.revision,ids.lot,ids.seller,ids.variant,cost.cents,cost.provenance]);
    await c.query("COMMIT"); return ids;
  } catch (error) { await c.query("ROLLBACK"); throw error; }
  finally {
    if (gates.length) {
      await c.query("BEGIN");
      for (const gate of gates) await c.query(`ALTER TABLE "${gate.table_name}" ENABLE TRIGGER "${gate.trigger_name}"`);
      await c.query("COMMIT");
    }
  }
}
