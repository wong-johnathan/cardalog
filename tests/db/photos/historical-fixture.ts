import { randomBytes, randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import pg from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../../../src/server/generated/prisma/client";
import { seed } from "../schema/fixtures";

// Historical mechanism fixture only. Replay exactly001-024, not026 followed by
// constraint downgrading. Migrator-owned routines retain their historical owners;
// this fixture proves restricted LOGIN row admission, not owner provisioning.
export async function historicalPhotosFixture(options: { seed: (c: pg.Client, ids: Awaited<ReturnType<typeof seed>>) => Promise<void> }) {
  const c = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL });
  await c.connect();
  const schema = `historic_${randomUUID().replaceAll("-", "")}`;
  const role = `ph_${randomUUID().replaceAll("-", "")}`;
  let runtime: PrismaClient | undefined;
  let createdRole = false;
  const close = async () => {
    await runtime?.$disconnect();
    await c.query("ROLLBACK");
    for (const name of [schema, `${schema}_guard`, `${schema}_jobs`]) await c.query(`DROP SCHEMA IF EXISTS "${name}" CASCADE`);
    if (createdRole) { await c.query(`DROP OWNED BY "${role}"`); await c.query(`DROP ROLE "${role}"`); }
    await c.end();
  };
  try {
    await c.query(`CREATE SCHEMA "${schema}"`);
    await c.query(`SET search_path TO "${schema}"`);
    const migrations = (await readdir("prisma/migrations")).filter((name) => /^\d{12}_/.test(name) && name.slice(8, 12) <= "0024").sort();
    if (migrations.length !== 24) throw new Error("HISTORICAL_MIGRATION_INVENTORY");
    for (const migration of migrations) await c.query(await readFile(`prisma/migrations/${migration}/migration.sql`, "utf8"));
    await c.query("BEGIN");
    for (const { tablename } of (await c.query('SELECT tablename FROM pg_tables WHERE schemaname=$1', [schema])).rows) await c.query(`ALTER TABLE "${tablename}" DISABLE TRIGGER guard_admit`);
    await c.query('ALTER TABLE "MutationReceipt" DISABLE TRIGGER guard_fresh_receipt');
    await c.query("COMMIT");
    const ids = await seed(c);
    const session = randomUUID();
    await c.query('INSERT INTO "Session" VALUES ($1,$2,\'fixture-hash\',now()+interval \'1 hour\',NULL)', [session, ids.seller]);
    await c.query('UPDATE "User" SET google_sub=$1 WHERE id=$2', [`fixture-${ids.seller}`, ids.seller]);
    await options.seed(c, ids);
    await c.query("BEGIN");
    for (const { tablename } of (await c.query('SELECT tablename FROM pg_tables WHERE schemaname=$1', [schema])).rows) await c.query(`ALTER TABLE "${tablename}" ENABLE TRIGGER guard_admit`);
    await c.query('ALTER TABLE "MutationReceipt" ENABLE TRIGGER guard_fresh_receipt');
    await c.query("COMMIT");
    const password = randomBytes(24).toString("hex");
    await c.query(`CREATE ROLE "${role}" LOGIN PASSWORD '${password}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`);
    createdRole = true;
    await c.query(`GRANT USAGE ON SCHEMA "${schema}" TO "${role}"`);
    await c.query(`GRANT EXECUTE ON FUNCTION require_read_committed_v1(),enter_auth_v1(text,uuid,uuid,uuid,uuid,text,text,uuid),prepare_write_v1(),finish_recovery_v1(uuid),seal_write_v1(uuid) TO "${role}"`);
    await c.query(`GRANT SELECT ON "Listing","ListingPhoto","MutationPrincipal","MutationReceipt" TO "${role}"`);
    await c.query(`GRANT INSERT ON "ListingPhoto","MutationReceipt" TO "${role}"`);
    await c.query(`GRANT UPDATE(position,label) ON "ListingPhoto" TO "${role}"`);
    const url = new URL(process.env.TEST_DATABASE_URL!); url.username = role; url.password = password;
    runtime = new PrismaClient({ adapter: new PrismaPg({ connectionString: url.toString(), options: `-c search_path=${schema}` }, { schema }) });
    return { db: { c, schema }, ids, session, runtime, role, close };
  } catch (error) { await close(); throw error; }
}
