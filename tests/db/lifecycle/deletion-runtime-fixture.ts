import { randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../../src/server/generated/prisma/client';
import { database, seed } from '../schema/fixtures';
import { completionFixture } from '../schema/completion-fixture';
import { entrySignatures, provisionGuardOwner } from '../../../prisma/provision-guard-owner';
import { provisionValidatorOwners } from '../../../prisma/provision-validator-owners';
import { provisionJobOwner } from '../../../prisma/provision-job-owner';
import { provisionDeletionOwner } from '../../../prisma/provision-deletion-owner';
import { deletionEntries } from '../../../prisma/deletion-contract';

export async function deletionRuntimeFixture(options: {pending?:boolean;social?:boolean;resale?:boolean;photos?:boolean;cost?:Parameters<typeof seed>[2];prepare?:(db:Awaited<ReturnType<typeof database>>,ids:Awaited<ReturnType<typeof seed>>)=>Promise<void>;afterCompletion?:(db:Awaited<ReturnType<typeof database>>,ids:Awaited<ReturnType<typeof seed>>)=>Promise<void>}={}) {
 const db=await database();const ids=await seed(db.c,undefined,options.cost);const sid=randomUUID(),bid=randomUUID();
 await db.c.query('INSERT INTO "Session" VALUES($1,$2,$3,clock_timestamp()+interval \'1 hour\',NULL),($4,$5,$6,clock_timestamp()+interval \'1 hour\',NULL)',[sid,ids.seller,randomUUID(),bid,ids.buyer,randomUUID()]);
 if(options.prepare) await options.prepare(db,ids);
 if(!options.pending) {await db.c.query('BEGIN');await completionFixture(db.c,ids);await db.c.query('COMMIT');}
 if(options.afterCompletion) await options.afterCompletion(db,ids);
 const third=randomUUID(),thirdSession=randomUUID(),buyerListing=randomUUID();
 if(options.resale) {
  await db.c.query('INSERT INTO "User"(id) VALUES($1)',[third]);
  await db.c.query('INSERT INTO "Session" VALUES($1,$2,$3,clock_timestamp()+interval \'1 hour\',NULL)',[thirdSession,third,randomUUID()]);
  await db.c.query(`INSERT INTO "Listing"(id,seller_id,variant_id,condition,quantity,unit_price_cents,status) VALUES($1,$2,$3,'NM',$4,200,'ACTIVE')`,[buyerListing,ids.buyer,ids.variant,options.pending?0:2]);
 }
 const conversation=randomUUID(),ownMessage=randomUUID(),subjectMessage=randomUUID();
 const photo=randomUUID();
 if(options.photos) await db.c.query(`INSERT INTO "ListingPhoto"(id,listing_id,object_key,position,label) VALUES($1,$2,$3,0,'synthetic private label')`,[photo,ids.listing,`${ids.seller}/${ids.listing}/final/${photo}`]);
 if(options.social) {
  await db.c.query('INSERT INTO "Conversation" VALUES($1,$2,$3,$4)',[conversation,ids.listing,ids.buyer,ids.seller]);
  await db.c.query('INSERT INTO "Message"(id,conversation_id,sender_id,kind,body) VALUES($1,$2,$3,\'TEXT\',\'survivor body\'),($4,$2,$5,\'TEXT\',\'deleted secret body\')',[ownMessage,conversation,ids.buyer,subjectMessage,ids.seller]);
 }
 const suffix=randomUUID().replaceAll('-','');const role='dl_'+suffix,guard='dg_'+suffix,job='dj_'+suffix,del='dd_'+suffix;
 const validators={domain:'ddv_'+suffix,catalogue:'dcv_'+suffix,retention:'drv_'+suffix};
 const roles=[role,guard,job,del,...Object.values(validators)];const password=randomBytes(24).toString('hex');
 for(const name of roles) await db.c.query(`CREATE ROLE "${name}" ${name===role?`LOGIN PASSWORD '${password}'`:'NOLOGIN'} NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`);
 const url=new URL(process.env.TEST_DATABASE_URL!);url.username=role;url.password=password;
 const settings={connectionString:url.toString(),options:`-c search_path=${db.schema}`};
 const pool=new pg.Pool({...settings,max:4});const runtime=new PrismaClient({adapter:new PrismaPg(settings,{schema:db.schema})});
 const close=async()=>{await pool.end();await runtime.$disconnect();await db.close();const admin=new pg.Client({connectionString:process.env.TEST_DATABASE_URL});await admin.connect();try {for(const r of roles) {await admin.query(`DROP OWNED BY "${r}"`);await admin.query(`DROP ROLE "${r}"`);}}finally{await admin.end();}};
 try {
  for(const {tablename} of (await db.c.query('SELECT tablename FROM pg_tables WHERE schemaname=$1 AND tablename<>\'ProviderApproval\'',[db.schema])).rows) await db.c.query(`ALTER TABLE "${tablename}" ENABLE TRIGGER guard_admit`);
  await db.c.query('ALTER TABLE "MutationReceipt" ENABLE TRIGGER guard_fresh_receipt');
  await provisionValidatorOwners(db.c,db.schema,validators);await provisionGuardOwner(db.c,db.schema,guard);await provisionJobOwner(db.c,db.schema,job,guard);await provisionDeletionOwner(db.c,db.schema,del);
  await db.c.query(`INSERT INTO "${db.schema}_guard".command VALUES($1,'DeletionStep.v1','SUBJECT_EFFECT',1)`,[role]);
  await db.c.query(`INSERT INTO "${db.schema}_guard".command VALUES($1,'MessageRead.v1','MESSAGE',1)`,[role]);
  await db.c.query(`GRANT USAGE ON SCHEMA "${db.schema}" TO "${role}"`);
  await db.c.query(`GRANT EXECUTE ON FUNCTION ${deletionEntries.join(',')},claim_subject_v1(uuid,integer),renew_subject_v1(uuid,uuid,bigint,integer),takeover_subject_v1(uuid,integer) TO "${role}"`);
  await db.c.query(`GRANT SELECT ON "User","Session","CounterpartBusiness","CounterpartAcquisition","CounterpartConversation","CounterpartMessage","CounterpartReadWatermark","Conversation","Message","ReadWatermark","Listing","Reservation","ReservationRevision","Transfer" TO "${role}"`);
  if(options.resale) {
   await db.c.query(`INSERT INTO "${db.schema}_guard".command SELECT $1,cmd,recipe,1 FROM unnest(ARRAY['DealReserve.v1','DealConfirm.v1','DealCostCorrection.v1','DealFinancialCorrection.v1'],ARRAY['DEAL','COMPLETE','COST_RECONCILE','FINANCIAL_CORRECTION'])t(cmd,recipe)`,[role]);
   await db.c.query(`GRANT EXECUTE ON FUNCTION ${entrySignatures.join(',')},require_read_committed_v1(),valid_cost(bigint,"CostProvenance") TO "${role}"`);
   await db.c.query(`GRANT SELECT ON "Lot","StockVersion","LedgerEntry","FinancialCorrection","CostCorrection","ReservationAllocation","SaleAllocation","MutationPrincipal","MutationReceipt","StockAdjustment","StockAdjustmentAllocation","Variant","Printing","Card","KeepOverride","VariantPolicy" TO "${role}"`);
   await db.c.query(`GRANT INSERT ON "Lot","Transfer","LedgerEntry","FinancialCorrection","CostCorrection","Reservation","ReservationRevision","ReservationAllocation","SaleAllocation","MutationReceipt","Outbox" TO "${role}"`);
   await db.c.query(`GRANT UPDATE ON "Lot","Reservation","Listing","StockVersion" TO "${role}"`);
  }
  return {db,ids,sid,bid,role,pool,runtime,settings,conversation,ownMessage,subjectMessage,third,thirdSession,buyerListing,photo,close};
 } catch(error) {await close();throw error;}
}
