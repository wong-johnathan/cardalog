import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../../../src/server/generated/prisma/client";
import { MessagesService } from "../../../src/server/messages/service";
import { TrustService } from "../../../src/server/trust/service";
import { ModerationService } from "../../../src/server/moderation/service";
import { hashOpaqueToken } from "../../../src/server/auth/token";
import { provisionValidatorOwners } from "../../../prisma/provision-validator-owners";
import { entrySignatures, provisionGuardOwner } from "../../../prisma/provision-guard-owner";
import { provisionJobOwner } from "../../../prisma/provision-job-owner";
import { jobSignatures } from "../../../prisma/provision-job-owner";
import { provisionDeletionOwner } from "../../../prisma/provision-deletion-owner";
import { kernelFixture } from "../transactions/kernel-fixture";
import { observeCommittedWrites } from "../transactions/write-observer";
import { completionFixture } from "../schema/completion-fixture";

// Synthetic B6 social runtime: MESSAGE / TRUST / REPORT / MODERATION recipes.
// Seeded: buyer (participant), third (non-participant), operator (operator=true),
// and the seeded reservation promoted to COMPLETED for the review path.
export async function socialFixture(pending = false) {
  const f = await kernelFixture();
  const sellerSession = randomUUID();
  const buyerSession = randomUUID();
  const third = randomUUID();
  const thirdSession = randomUUID();
  const operator = randomUUID();
  const operatorSession = randomUUID();
  const tokens = { seller: `seller-${randomUUID()}`, buyer: `buyer-${randomUUID()}`, third: `third-${randomUUID()}`, operator: `operator-${randomUUID()}` };
  await f.db.c.query('INSERT INTO "Session" VALUES ($1,$2,$3,now()+interval \'1 hour\',NULL)', [sellerSession, f.ids.seller, hashOpaqueToken(tokens.seller)]);
  await f.db.c.query('INSERT INTO "Session" VALUES ($1,$2,$3,now()+interval \'1 hour\',NULL)', [buyerSession, f.ids.buyer, hashOpaqueToken(tokens.buyer)]);
  await f.db.c.query('INSERT INTO "User"(id) VALUES ($1)', [third]);
  await f.db.c.query('INSERT INTO "User"(id,operator) VALUES ($1,true)', [operator]);
  await f.db.c.query('INSERT INTO "Session" VALUES ($1,$2,$3,now()+interval \'1 hour\',NULL)', [thirdSession, third, hashOpaqueToken(tokens.third)]);
  await f.db.c.query('INSERT INTO "Session" VALUES ($1,$2,$3,now()+interval \'1 hour\',NULL)', [operatorSession, operator, hashOpaqueToken(tokens.operator)]);
  await f.db.c.query("BEGIN");
  if (!pending) await completionFixture(f.db.c, f.ids);
  await f.db.c.query("COMMIT");
  const suffix = randomUUID().replaceAll("-", "");
  const role = `sr_${suffix}`, guard = `sg_${suffix}`, job = `sj_${suffix}`, deletion = `sx_${suffix}`;
  const validators = { domain: `sd_${suffix}`, catalogue: `sc_${suffix}`, retention: `st_${suffix}` };
  const roles = [role, guard, job, deletion, ...Object.values(validators)];
  const admin = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL }); await admin.connect();
  const password = randomBytes(24).toString("hex");
  for (const r of roles) await admin.query(`CREATE ROLE "${r}" ${r === role ? `LOGIN PASSWORD '${password}'` : "NOLOGIN"} NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`);
  const url = new URL(process.env.TEST_DATABASE_URL!); url.username = role; url.password = password;
  const settings = { connectionString: url.toString(), options: `-c search_path=${f.db.schema}` };
  const runtime = new PrismaClient({ adapter: new PrismaPg(settings, { schema: f.db.schema }) });
  let flush: (() => Promise<void>) | undefined;
  const close = async () => {
    await runtime.$disconnect();
    await f.db.c.query("ROLLBACK"); await flush?.(); await f.close();
    try { for (const r of roles) { await admin.query(`DROP OWNED BY "${r}"`); await admin.query(`DROP ROLE "${r}"`); } } finally { await admin.end(); }
  };
  try {
    await f.db.c.query("BEGIN");
    for (const { tablename } of (await f.db.c.query('SELECT tablename FROM pg_tables WHERE schemaname=$1 AND tablename<>\'ProviderApproval\'', [f.db.schema])).rows) await f.db.c.query(`ALTER TABLE "${tablename}" ENABLE TRIGGER guard_admit`);
    await f.db.c.query('ALTER TABLE "MutationReceipt" ENABLE TRIGGER guard_fresh_receipt');
    await f.db.c.query("COMMIT");
    await provisionValidatorOwners(f.db.c, f.db.schema, validators);
    await provisionGuardOwner(f.db.c, f.db.schema, guard);
    await provisionJobOwner(f.db.c, f.db.schema, job, guard);
    await provisionDeletionOwner(f.db.c, f.db.schema, deletion);
    await f.db.c.query("BEGIN");
    await f.db.c.query(`INSERT INTO "${f.db.schema}_guard".command SELECT $1,cmd,recipe,1 FROM unnest(ARRAY['MessageEnquire.v1','MessageSend.v1','MessageRead.v1','ReviewCreate.v1','ReferenceCreate.v1','ReportCreate.v1','ModerationAct.v1'],ARRAY['MESSAGE','MESSAGE','MESSAGE','TRUST','TRUST','REPORT','MODERATION']) AS t(cmd,recipe)`, [role]);
    await f.db.c.query(`GRANT USAGE ON SCHEMA "${f.db.schema}" TO "${role}"`);
    // Match deployment's non-secret approval columns and exact provider identities.
    await f.db.c.query(`GRANT SELECT (game_code,source,enabled,approved_at) ON "ProviderApproval" TO "${role}"`);
    await f.db.c.query(`GRANT SELECT ON "SourceIdentity" TO "${role}"`);
    await f.db.c.query(`GRANT EXECUTE ON FUNCTION require_read_committed_v1(),valid_cost(bigint,"CostProvenance"),${entrySignatures.join(",")},${jobSignatures.join(",")} TO "${role}"`);
    // Migration025's survivor-only read projection and closed ACK entry. No
    // retention/private-chain rights or direct detached-message DML are granted.
    await f.db.c.query(`GRANT EXECUTE ON FUNCTION detached_ack_v1(uuid,uuid,uuid,uuid,text) TO "${role}"`);
    await f.db.c.query(`GRANT SELECT ON "CounterpartConversation","CounterpartMessage","CounterpartReadWatermark" TO "${role}"`);
    await f.db.c.query(`GRANT SELECT ON "Session","User","Variant","Listing","ListingPhoto","Reservation","MutationPrincipal","MutationReceipt","Conversation","Message","ReadWatermark","Review","Reference","Report","ModerationAction" TO "${role}"`);
    await f.db.c.query(`GRANT INSERT ON "MutationReceipt","Conversation","Message","ReadWatermark","Review","Reference","Report","ModerationAction" TO "${role}"`);
    await f.db.c.query(`GRANT UPDATE ON "ReadWatermark","Report","Listing","User","Session" TO "${role}"`);
    await f.db.c.query("COMMIT");
    flush = await observeCommittedWrites(f.db.c, f.db.schema);
    const sellerMessages = new MessagesService(runtime, { user_id: f.ids.seller, session_id: f.session });
    const buyerMessages = new MessagesService(runtime, { user_id: f.ids.buyer, session_id: buyerSession });
    const thirdMessages = new MessagesService(runtime, { user_id: third, session_id: thirdSession });
    const sellerTrust = new TrustService(runtime, { user_id: f.ids.seller, session_id: f.session });
    const buyerTrust = new TrustService(runtime, { user_id: f.ids.buyer, session_id: buyerSession });
    const thirdTrust = new TrustService(runtime, { user_id: third, session_id: thirdSession });
    const operatorModeration = new ModerationService(runtime, { user_id: operator, session_id: operatorSession, operator: true });
    const buyerModeration = new ModerationService(runtime, { user_id: f.ids.buyer, session_id: buyerSession, operator: false });
    return { ...f, runtime, settings, roleUrl: url.toString(), role, guard, job, third, operator, sellerSession, buyerSession, thirdSession, operatorSession, tokens, sellerMessages, buyerMessages, thirdMessages, sellerTrust, buyerTrust, thirdTrust, operatorModeration, buyerModeration, close };
  } catch (error) { await close(); throw error; }
}
