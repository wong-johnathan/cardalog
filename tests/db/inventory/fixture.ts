import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../../../src/server/generated/prisma/client";
import { InventoryService } from "../../../src/server/inventory/service";
import { hashOpaqueToken } from "../../../src/server/auth/token";
import { provisionValidatorOwners } from "../../../prisma/provision-validator-owners";
import { entrySignatures, provisionGuardOwner } from "../../../prisma/provision-guard-owner";
import { provisionJobOwner } from "../../../prisma/provision-job-owner";
import { kernelFixture } from "../transactions/kernel-fixture";
import { observeCommittedWrites } from "../transactions/write-observer";

// Synthetic migrator seed ONLY before runtime roles exist and all ingress is
// enabled/provisioned. No test runtime uses owner credentials or disables gates.
export async function inventoryFixture(options: { fresh?: boolean; disabled?: boolean; revoked?: boolean; expired?: boolean; seed?: (c: pg.Client, ids: Awaited<ReturnType<typeof kernelFixture>>["ids"]) => Promise<void> } = {}) {
  const f = await kernelFixture();
  const token = "inventory-fixture-session";
  const buyerToken = "inventory-fixture-buyer";
  const buyerSession = randomUUID();
  if (options.fresh !== false) {
    const owner = randomUUID();
    await f.db.c.query('INSERT INTO "User"(id) VALUES ($1)', [owner]);
    f.ids.seller = owner;
  }
  await f.db.c.query('UPDATE "Session" SET user_id=$1,token_hash=$2,revoked_at=$3,expires_at=$4 WHERE id=$5', [f.ids.seller, hashOpaqueToken(token), options.revoked ? new Date() : null, new Date(Date.now() + (options.expired ? -60000 : 3600000)), f.session]);
  if (options.disabled) await f.db.c.query('UPDATE "User" SET disabled_at=now() WHERE id=$1', [f.ids.seller]);
  await f.db.c.query('INSERT INTO "Session" VALUES ($1,$2,$3,now()+interval \'1 hour\',NULL)', [buyerSession, f.ids.buyer, hashOpaqueToken(buyerToken)]);
  await options.seed?.(f.db.c, f.ids);
  const suffix = randomUUID().replaceAll("-", "");
  const role = `ir_${suffix}`, guard = `ig_${suffix}`, job = `ij_${suffix}`;
  const validators = { domain: `id_${suffix}`, catalogue: `ic_${suffix}`, retention: `it_${suffix}` };
  const roles = [role, guard, job, ...Object.values(validators)];
  const admin = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL }); await admin.connect();
  const password = randomBytes(24).toString("hex");
  for (const r of roles) await admin.query(`CREATE ROLE "${r}" ${r === role ? `LOGIN PASSWORD '${password}'` : "NOLOGIN"} NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`);
  const url = new URL(process.env.TEST_DATABASE_URL!); url.username = role; url.password = password;
  const settings = { connectionString: url.toString(), options: `-c search_path=${f.db.schema}` };
  const runtime = new PrismaClient({ adapter: new PrismaPg(settings, { schema: f.db.schema }) });
  const a = new pg.Client(settings); const b = new pg.Client(settings);
  let flush: (() => Promise<void>) | undefined;
  const close = async () => {
    await runtime.$disconnect(); await a.end(); await b.end();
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
    await f.db.c.query("BEGIN");
    await f.db.c.query(`INSERT INTO "${f.db.schema}_guard".command SELECT $1,cmd,'INVENTORY',1 FROM unnest(ARRAY['InventoryAdd.v1','InventoryKeep.v1','InventoryCommit.v1','InventoryCost.v1']) cmd`, [role]);
    await f.db.c.query(`GRANT USAGE ON SCHEMA "${f.db.schema}" TO "${role}"`);
    // Match deployment's non-secret approval columns and exact provider identities.
    await f.db.c.query(`GRANT SELECT (game_code,source,enabled,approved_at) ON "ProviderApproval" TO "${role}"`);
    await f.db.c.query(`GRANT SELECT ON "SourceIdentity" TO "${role}"`);
    await f.db.c.query(`GRANT EXECUTE ON FUNCTION require_read_committed_v1(),valid_cost(bigint,"CostProvenance"),${entrySignatures.join(",")} TO "${role}"`);
    await f.db.c.query(`GRANT SELECT ON "Session","User","Variant","Printing","Card","VariantPolicy","KeepOverride","CostCorrection","StockAdjustmentAllocation","MutationPrincipal","MutationReceipt","StockVersion","StockAdjustment","Outbox","Listing","Reservation","ReservationAllocation","Lot","LedgerEntry","Transfer" TO "${role}"`);
    await f.db.c.query(`GRANT INSERT ON "Lot","KeepOverride","CostCorrection","StockAdjustment","StockAdjustmentAllocation","Outbox","MutationReceipt" TO "${role}"`);
    await f.db.c.query(`GRANT UPDATE ON "Lot","KeepOverride","StockVersion" TO "${role}"`);
    await f.db.c.query("COMMIT");
    flush = await observeCommittedWrites(f.db.c, f.db.schema);
    await a.connect(); await b.connect();
    const key = Buffer.alloc(32, 7);
    const service = new InventoryService(runtime, { user_id: f.ids.seller, session_id: f.session }, key);
    // Exposed so a production-route test can point DATABASE_URL at this exact
    // restricted LOGIN role (random ephemeral password; not a real credential).
    return { ...f, runtime, a, b, role, guard, job, key, service, token, buyerToken, buyerSession, roleUrl: url.toString(), close };
  } catch (error) { await close(); throw error; }
}
