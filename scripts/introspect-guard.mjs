import { mkdtemp, rm, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";

// Throwaway introspection: apply migrations 001..020 into an isolated schema and
// dump the installed guard function bodies + context columns so the B6 migration
// can be written against exact current text (not reconstructed from history).
async function main() {
  const { default: EmbeddedPostgres } = await import("embedded-postgres");
  const directory = await mkdtemp(join(tmpdir(), "b6-pg-"));
  const port = await new Promise((resolve, reject) => {
    const server = createServer(); server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const selected = server.address().port;
      server.close((error) => error ? reject(error) : resolve(selected));
    });
  });
  const password = randomBytes(24).toString("hex");
  const cluster = new EmbeddedPostgres({
    databaseDir: join(directory, "data"), user: "cardalog_test", password, port,
    persistent: false, createPostgresUser: false, authMethod: "scram-sha-256",
    initdbFlags: ["--locale=C", "--lc-messages=C", "--encoding=UTF8", "--no-sync"],
    postgresFlags: ["-h", "127.0.0.1", "-k", directory, "-c", "fsync=off", "-c", "synchronous_commit=off", "-c", "full_page_writes=off"],
    onLog: () => {}, onError: (error) => console.error("PostgreSQL:", error),
  });
  await cluster.initialise();
  await cluster.start();
  const admin = cluster.getPgClient("postgres", "127.0.0.1");
  await admin.connect();
  await admin.query("CREATE DATABASE cardalog_test");
  const url = `postgres://cardalog_test:${password}@127.0.0.1:${port}/cardalog_test`;
  const c = new pg.Client({ connectionString: url }); await c.connect();
  const schema = `intro_${randomUUID().replaceAll("-", "")}`;
  await c.query(`CREATE SCHEMA "${schema}"`); await c.query(`SET search_path TO "${schema}"`);
  const migs = (await readdir("prisma/migrations")).sort();
  for (const m of migs) {
    if (m.includes(".")) continue;
    await c.query(await readFile(`prisma/migrations/${m}/migration.sql`, "utf8"));
  }
  const cols = (await c.query(`SELECT column_name,data_type,is_nullable FROM information_schema.columns WHERE table_schema=$1 AND table_name='context' ORDER BY ordinal_position`, [schema+"_guard"])).rows;
  console.log("=== CONTEXT COLUMNS ===");
  for (const col of cols) console.log(`${col.column_name} ${col.data_type} ${col.is_nullable}`);
  for (const fn of ["admit_v1", "auth_admit_v1", "principal_v2"]) {
    const r = await c.query(`SELECT pg_get_functiondef(p.oid) d FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname=$1 AND p.proname=$2 LIMIT 1`, [schema+"_guard", fn]);
    console.log(`\n=== ${fn} ===\n${r.rows[0]?.d ?? "NOT FOUND"}`);
  }
  for (const fn of ["seal_write_v1", "seal_domain_v1", "enter_owner_v1", "enter_auth_v1", "prepare_write_v1", "prepare_deal_domain_v2", "enter_user_v1"]) {
    const r = await c.query(`SELECT pg_get_functiondef(p.oid) d FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname=$1 AND p.proname=$2 LIMIT 1`, [schema, fn]);
    console.log(`\n=== ${fn} ===\n${r.rows[0]?.d ?? "NOT FOUND"}`);
  }
  await c.end(); await admin.end();
  await cluster.stop();
  await rm(directory, { recursive: true, force: true });
}
main().catch((e) => { console.error(e); process.exit(1); });
