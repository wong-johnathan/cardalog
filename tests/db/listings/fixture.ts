import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../../../src/server/generated/prisma/client";
import { ListingsService } from "../../../src/server/listings/service";
import { provisionValidatorOwners } from "../../../prisma/provision-validator-owners";
import { entrySignatures, provisionGuardOwner } from "../../../prisma/provision-guard-owner";
import { provisionJobOwner } from "../../../prisma/provision-job-owner";
import { kernelFixture } from "../transactions/kernel-fixture";
import { observeCommittedWrites } from "../transactions/write-observer";

// Synthetic LISTING-recipe runtime for B5. Only the seller LOGIN role is used;
// owner credentials and gates are never disabled.
export async function listingsFixture(options: { seed?: (c: pg.Client, ids: Awaited<ReturnType<typeof kernelFixture>>["ids"]) => Promise<void> } = {}) {
  const f = await kernelFixture();
  const buyerSession = randomUUID();
  await f.db.c.query('INSERT INTO "Session" VALUES ($1,$2,$3,now()+interval \'1 hour\',NULL)', [buyerSession, f.ids.buyer, "buyer-hash"]);
  // B5: the seller is verified by default (Google identity); the shared seed
  // leaves google_sub NULL so unverified-refusal tests can drop it back.
  await f.db.c.query('UPDATE "User" SET google_sub=$1 WHERE id=$2', [`google-${f.ids.seller}`, f.ids.seller]);
  // B5 listings fixture default: zero keep target (sell everything). This keeps
  // the stock-safety mechanics under test independent of the keep floor, which
  // is exercised explicitly by dedicated keep/surplus tests.
  await f.db.c.query('INSERT INTO "KeepOverride"(user_id,variant_id,keep) VALUES ($1,$2,0)', [f.ids.seller, f.ids.variant]);
  await options.seed?.(f.db.c, f.ids);
  const suffix = randomUUID().replaceAll("-", "");
  const role = `lr_${suffix}`, guard = `lg_${suffix}`, job = `lj_${suffix}`;
  const validators = { domain: `ld_${suffix}`, catalogue: `lc_${suffix}`, retention: `lt_${suffix}` };
  const roles = [role, guard, job, ...Object.values(validators)];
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
    await f.db.c.query("BEGIN");
    await f.db.c.query(`INSERT INTO "${f.db.schema}_guard".command SELECT $1,cmd,'LISTING',1 FROM unnest(ARRAY['ListingCreate.v1','ListingEdit.v1','ListingClose.v1']) cmd`, [role]);
    await f.db.c.query(`GRANT USAGE ON SCHEMA "${f.db.schema}" TO "${role}"`);
    // Match deployment's non-secret approval columns and exact provider identities.
    await f.db.c.query(`GRANT SELECT (game_code,source,enabled,approved_at) ON "ProviderApproval" TO "${role}"`);
    await f.db.c.query(`GRANT SELECT ON "SourceIdentity" TO "${role}"`);
    await f.db.c.query(`GRANT EXECUTE ON FUNCTION require_read_committed_v1(),${entrySignatures.join(",")} TO "${role}"`);
    await f.db.c.query(`GRANT SELECT ON "Session","User","AuthToken","Variant","Printing","Card","VariantPolicy","KeepOverride","Listing","ListingPhoto","StockVersion","MutationPrincipal","MutationReceipt","Reservation","ReservationAllocation","Lot","PricePoint" TO "${role}"`);
    await f.db.c.query(`GRANT INSERT ON "Listing","MutationReceipt" TO "${role}"`);
    await f.db.c.query(`GRANT UPDATE ON "Listing","StockVersion","ListingPhoto" TO "${role}"`);
    await f.db.c.query("COMMIT");
    flush = await observeCommittedWrites(f.db.c, f.db.schema);
    const key = Buffer.alloc(32, 7);
    const service = new ListingsService(runtime, { user_id: f.ids.seller, session_id: f.session }, key);
    const buyerService = new ListingsService(runtime, { user_id: f.ids.buyer, session_id: buyerSession }, key);
    // Production-route tests must authenticate as this LOGIN, not SET ROLE on
    // the administrator connection: guarded admission checks session_user.
    url.searchParams.set("options", settings.options);
    return { ...f, runtime, runtimeUrl: url.toString(), role, guard, job, key, service, buyerService, close };
  } catch (error) { await close(); throw error; }
}
