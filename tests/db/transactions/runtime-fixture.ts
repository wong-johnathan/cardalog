import { randomBytes, randomUUID } from "node:crypto";
import { PrismaPg } from "@prisma/adapter-pg";
import pg from "pg";
import { PrismaClient } from "../../../src/server/generated/prisma/client";
import { provisionValidatorOwners } from "../../../prisma/provision-validator-owners";
import { entrySignatures, provisionGuardOwner } from "../../../prisma/provision-guard-owner";
import { kernelFixture } from "./kernel-fixture";
import { reverseDeal } from "./reverse-deal";
import { jobSignatures, provisionJobOwner } from "../../../prisma/provision-job-owner";
import { observeCommittedWrites } from "./write-observer";
import { seed } from '../schema/fixtures';

export async function runtimeFixture(options: { freshOwner?: boolean; connectionString?: string; outboxOnly?: boolean; absentBuyerStock?: boolean; reverseDeal?: boolean; sharedSellerFixture?:boolean } = {}) {
  const started=performance.now();
  const mark=(stage:string)=>console.info('runtime fixture stage',JSON.stringify({stage,ms:performance.now()-started}));
  mark('fixture.start');
  const f = await kernelFixture();
  mark('fixture.kernel-seed-ready');
  const buyerSession=randomUUID();
  await f.db.c.query('INSERT INTO "Session" VALUES ($1,$2,\'buyer-token\',now()+interval \'1 hour\',NULL)',[buyerSession,f.ids.buyer]);
  if(options.absentBuyerStock) await f.db.c.query('DELETE FROM "StockVersion" WHERE user_id=$1',[f.ids.buyer]);
  const reverseIds=options.reverseDeal ? await reverseDeal(f.db.c,f.ids) : undefined;
  const extraIds=options.sharedSellerFixture?await seed(f.db.c,{seller:f.ids.seller,principal:f.ids.principal,name:'shared-seller-second-variant'}):undefined;
  const unrelatedIds=options.sharedSellerFixture?await seed(f.db.c,{seller:f.ids.seller,principal:f.ids.principal,name:'shared-seller-unrelated-variant'}):undefined;
  if(extraIds)await f.db.c.query('DELETE FROM "StockVersion" WHERE user_id=$1',[extraIds.buyer]);
  if (options.freshOwner) {
    const user=randomUUID();
    await f.db.c.query('INSERT INTO "User"(id) VALUES ($1)',[user]);
    await f.db.c.query('UPDATE "Session" SET user_id=$1 WHERE id=$2',[user,f.session]);
    f.ids.seller=user;
    f.definition.identity.user_id=user;
  }
  const suffix = randomUUID().replaceAll("-", "");
  const role = `runtime_${suffix}`; const guard = `guard_${suffix}`;
  const jobOwner=`job_${suffix}`;
  const validators = { domain:`vd_${suffix}`, catalogue:`vc_${suffix}`, retention:`vr_${suffix}` };
  const password = randomBytes(24).toString("hex");
  const owner = (await f.db.c.query("SELECT current_user AS name")).rows[0].name as string;
  const roles = [role,guard,jobOwner,...Object.values(validators)];
  const admin = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL }); await admin.connect();
  await admin.query("BEGIN");
  for (const r of [guard,jobOwner,...Object.values(validators)]) await admin.query(`CREATE ROLE "${r}" NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`);
  await admin.query(`CREATE ROLE "${role}" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS PASSWORD '${password}'`);
  await admin.query("COMMIT");
  const url = new URL(process.env.TEST_DATABASE_URL!); url.username=role; url.password=password;
  const settings = { connectionString:url.toString(), options:`-c search_path=${f.db.schema}` };
  const faultSettings = options.connectionString ? (() => { const fault=new URL(options.connectionString); fault.username=role; fault.password=password; return {...settings,connectionString:fault.toString()}; })() : settings;
  const runtime = new PrismaClient({ adapter:new PrismaPg(faultSettings,{schema:f.db.schema}) });
  const a = new pg.Client(settings); const b = new pg.Client(settings);
  let flushWrites:(()=>Promise<void>)|undefined;
  const cleanup = async () => {
    mark('fixture.close.start');
    await runtime.$disconnect(); await a.end(); await b.end(); await f.db.c.query("ROLLBACK");
    if(flushWrites) await flushWrites();
    await f.close();
    try { for (const r of roles) { await admin.query(`DROP OWNED BY "${r}"`); await admin.query(`DROP ROLE "${r}"`); } } finally { await admin.end();mark('fixture.close.end'); }
  };
  try {
    // End the explicitly isolated migrator seed phase BEFORE provisioning.
    // Provisioning must reject disabled or retargeted ingress, never repair it.
    await f.db.c.query("BEGIN");
    for (const { tablename } of (await f.db.c.query('SELECT tablename FROM pg_tables WHERE schemaname=$1 AND tablename<>\'ProviderApproval\'', [f.db.schema])).rows) {
      await f.db.c.query(`ALTER TABLE "${f.db.schema}"."${tablename}" ENABLE TRIGGER guard_admit`);
    }
    await f.db.c.query('ALTER TABLE "MutationReceipt" ENABLE TRIGGER guard_fresh_receipt');
    await f.db.c.query("COMMIT");
    await provisionValidatorOwners(f.db.c,f.db.schema,validators);
    await provisionGuardOwner(f.db.c,f.db.schema,guard);
    await provisionJobOwner(f.db.c,f.db.schema,jobOwner,guard);
    mark('fixture.provisioned');
    // Synthetic commands ONLY in uniquely isolated test schemas. Migration
    // ships an empty registry and never enables Fixture commands in production.
    if (!/^test_[0-9a-f]{32}$/.test(f.db.schema)) throw new Error("FIXTURE_SCHEMA_REQUIRED");
    // Publish the isolated registration and exact runtime grants atomically.
    // Do not spend a durable commit per GRANT while a 30s test clock runs.
    await f.db.c.query("BEGIN");
    await f.db.c.query(`INSERT INTO "${f.db.schema}_guard".command VALUES ($1,'Fixture.v1',$2,1),($1,'OfferFixture.v1','LISTING',1),($1,'OtherFixture.v1','ADJUSTMENT',1)`, [role,options.outboxOnly ? "OUTBOX" : "ADJUSTMENT"]);
    await f.db.c.query(`INSERT INTO "${f.db.schema}_guard".command VALUES ($1,'CompleteFixture.v1','COMPLETE',1),($1,'CompletionFault.v1','COMPLETE',1)`,[role]);
    await f.db.c.query(`INSERT INTO "${f.db.schema}_guard".command VALUES ($1,'ConfirmFixture.v1','COMPLETE',1),($1,'AutoFixture.v1','COMPLETE',1)`,[role]);
    await f.db.c.query(`INSERT INTO "${f.db.schema}_jobs".capability VALUES ($1,'auto-transfer.v1','auto-transfer',$2)`,[role,f.ids.reservation]);
    await f.db.c.query(`GRANT USAGE ON SCHEMA "${f.db.schema}" TO "${role}"`);
    await f.db.c.query(`GRANT EXECUTE ON FUNCTION require_read_committed_v1(),valid_cost(bigint,"CostProvenance"),${entrySignatures.join(",")} TO "${role}"`);
    await f.db.c.query(`GRANT EXECUTE ON FUNCTION ${jobSignatures.join(",")} TO "${role}"`);
    await f.db.c.query(`GRANT SELECT ON "WorkerJob" TO "${role}"`);
    await f.db.c.query(`GRANT UPDATE(cursor,accepted_count) ON "WorkerJob" TO "${role}"`);
    await f.db.c.query(`GRANT SELECT ON "User","Session","MutationPrincipal","MutationReceipt","StockVersion","StockAdjustment","Outbox","Listing","Reservation","Lot" TO "${role}"`);
    await f.db.c.query(`GRANT INSERT ON "MutationReceipt","StockAdjustment","Outbox","Listing" TO "${role}"`);
    await f.db.c.query(`GRANT UPDATE ON "StockVersion","Listing" TO "${role}"`);
    await f.db.c.query(`GRANT SELECT ON "ReservationRevision","ReservationAllocation","Transfer","SaleAllocation","LedgerEntry" TO "${role}"`);
    await f.db.c.query(`GRANT INSERT ON "Lot","Transfer","SaleAllocation","LedgerEntry" TO "${role}"`);
    await f.db.c.query(`GRANT UPDATE ON "Reservation","Lot" TO "${role}"`);
    await f.db.c.query("COMMIT");

    mark('fixture.observer.start');
    flushWrites=await observeCommittedWrites(f.db.c,f.db.schema);
    mark('fixture.observer.end');
    await a.connect(); await b.connect();
    mark('fixture.ready');
    return { ...f,jobOwner,reverseIds,extraIds,unrelatedIds,buyerSession,role,owner,guard,validators,runtime,a,b,roleSettings:settings,close:cleanup };
  } catch (error) { await cleanup(); throw error; }
}
