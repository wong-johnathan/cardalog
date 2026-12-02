import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../../../src/server/generated/prisma/client";
import { database } from "../schema/fixtures";
import { provisionGuardOwner, entrySignatures } from "../../../prisma/provision-guard-owner";
import { provisionJobOwner, jobSignatures } from "../../../prisma/provision-job-owner";
import { provisionValidatorOwners } from "../../../prisma/provision-validator-owners";
export async function ingestionFixture(initialPartition = "SYNTHETIC:v1:MTG") {
  const db = await database();
  const suffix = randomUUID().replaceAll("-", "");
  const role = `ir_${suffix}`, transfer = `it_${suffix}`, guard = `ig_${suffix}`, job = `ij_${suffix}`;
  const validators = { domain: `id_${suffix}`, catalogue: `ic_${suffix}`, retention: `ie_${suffix}` };
  const roles = [role, transfer, guard, job, ...Object.values(validators)];
  const password = randomBytes(24).toString("hex");
  const clients: pg.Client[] = [];
  let runtime: PrismaClient | undefined;
  for (const r of roles) await db.c.query(`CREATE ROLE "${r}" ${[role, transfer].includes(r) ? `LOGIN PASSWORD '${password}'` : "NOLOGIN"} NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`);
  const close = async () => {
    await runtime?.$disconnect();
    for (const c of clients) { await c.query("ROLLBACK"); await c.end(); }
    await db.c.query("ROLLBACK"); await db.close();
    const admin = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL }); await admin.connect();
    try { for (const r of roles) { await admin.query(`DROP OWNED BY "${r}"`); await admin.query(`DROP ROLE "${r}"`); } } finally { await admin.end(); }
  };
  try {
    await db.c.query("BEGIN");
    for (const { tablename } of (await db.c.query("SELECT tablename FROM pg_tables WHERE schemaname=$1 AND tablename<>'ProviderApproval'", [db.schema])).rows) await db.c.query(`ALTER TABLE "${tablename}" ENABLE TRIGGER guard_admit`);
    await db.c.query('ALTER TABLE "MutationReceipt" ENABLE TRIGGER guard_fresh_receipt'); await db.c.query("COMMIT");
    await provisionValidatorOwners(db.c, db.schema, validators);
    await provisionGuardOwner(db.c, db.schema, guard); await provisionJobOwner(db.c, db.schema, job, guard);
    await db.c.query(`INSERT INTO "${db.schema}_jobs".capability VALUES($1,'ingestion.v1','ingestion','SYNTHETIC:v1:MTG'),($2,'auto-transfer.v1','auto-transfer','transfer-fixture')`, [role, transfer]);
    for (const game of ["POKEMON", "GA", "RIFTBOUND", "LORCANA"]) await db.c.query(`INSERT INTO "${db.schema}_jobs".capability VALUES($1,'ingestion.v1','ingestion',$2)`, [role, `SYNTHETIC:v1:${game}`]);
    await db.c.query(`INSERT INTO "${db.schema}_guard".command VALUES($1,'IngestPage.v1','INGESTION',1),($1,'IngestFailure.v1','INGESTION',1),($2,'Complete.v1','COMPLETE',1)`, [role, transfer]);
    for (const r of [role, transfer]) {
      await db.c.query(`GRANT USAGE ON SCHEMA "${db.schema}" TO "${r}"`);
      await db.c.query(`GRANT EXECUTE ON FUNCTION ${[...entrySignatures, ...jobSignatures].join(",")} TO "${r}"`);
      await db.c.query(`GRANT SELECT ON "WorkerJob","Card","Printing","Variant","PricePoint","Quarantine","SourceIdentity","MutationReceipt" TO "${r}"`);
      await db.c.query(`GRANT SELECT (game_code,source,enabled,approved_at) ON "ProviderApproval" TO "${r}"`);
    }
    const connect = async (login = role) => {
      const url = new URL(process.env.TEST_DATABASE_URL!); url.username = login; url.password = password;
      const c = new pg.Client({ connectionString: url.toString(), options: `-c search_path=${db.schema}` }); await c.connect(); clients.push(c); return c;
    };
    const c = await connect();
    const runtimeUrl = new URL(process.env.TEST_DATABASE_URL!); runtimeUrl.username = role; runtimeUrl.password = password;
    runtime = new PrismaClient({ adapter: new PrismaPg({ connectionString: runtimeUrl.toString(), options: `-c search_path=${db.schema}` }, { schema: db.schema }) });
    const lease = (await c.query("SELECT * FROM claim_job_v1('ingestion',$1,60)", [initialPartition])).rows[0] as { job_id: string; run_id: string; fence: string };
    const apply = (page: unknown, client = c, proof = lease) => client.query("SELECT ingest_page_v1($1::uuid,$2::uuid,$3::bigint,$4::jsonb) result", [proof.job_id, proof.run_id, proof.fence, JSON.stringify(page)]).then(r => r.rows[0]!.result);
    return { db, c, runtime, role, transfer, connect, lease, apply, roleUrl: runtimeUrl.toString(), close };
  } catch (error) { await close(); throw error; }
}
