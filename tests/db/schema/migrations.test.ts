import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, cp, readFile, readdir, writeFile, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import pg from "pg";
import { expect, it } from "vitest";
import { database, seed } from "./fixtures";

async function migrationFixture() {
  await mkdir(".verification", { recursive: true });
  const directory = await mkdtemp(resolve(".verification/b1-migrate-"));
  const schema = `test_${randomUUID().replaceAll("-", "")}`;
  const c = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL }); await c.connect();
  await c.query(`CREATE SCHEMA "${schema}"`); await c.query(`SET search_path TO "${schema}"`);
  const url = new URL(process.env.TEST_DATABASE_URL!); url.searchParams.set("schema",schema);
  await cp("prisma/migrations",`${directory}/migrations`,{ recursive: true });
  await cp("prisma/schema.prisma",`${directory}/schema.prisma`);
  await writeFile(`${directory}/prisma.config.ts`, `import { defineConfig } from "prisma/config";\nexport default defineConfig({schema: "./schema.prisma", migrations: {path:"./migrations"}, datasource:{url:process.env.PRISMA_DATABASE_URL!}});\n`);
  const cli = (...args: string[]) => {
    const result = spawnSync(resolve("node_modules/.bin/prisma"),[...args,"--config",`${directory}/prisma.config.ts`],{
      encoding:"utf8",timeout:60000,env:{...process.env,PRISMA_DATABASE_URL:url.toString()},
    });
    if (result.error) throw result.error;
    return { code:result.status, output:result.stdout+result.stderr };
  };
  return { c, schema, directory, cli, close:async () => {
    await c.query("ROLLBACK"); await c.query(`DROP SCHEMA "${schema}" CASCADE`); await c.query(`DROP SCHEMA IF EXISTS "${schema}_guard" CASCADE`); await c.query(`DROP SCHEMA IF EXISTS "${schema}_jobs" CASCADE`); await c.end(); await rm(directory,{recursive:true,force:true});
  } };
}
async function inventory(c: pg.Client) {
  const result = await c.query(`SELECT 'constraint' kind, cl.relname||'.'||co.conname name, pg_get_constraintdef(co.oid) def
    FROM pg_constraint co JOIN pg_class cl ON cl.oid=co.conrelid JOIN pg_namespace ns ON ns.oid=cl.relnamespace
    WHERE ns.nspname IN (current_schema(),current_schema()||'_guard',current_schema()||'_jobs') AND cl.relname<>'_prisma_migrations'
    UNION ALL SELECT 'trigger', cl.relname||'.'||t.tgname, pg_get_triggerdef(t.oid)
    FROM pg_trigger t JOIN pg_class cl ON cl.oid=t.tgrelid JOIN pg_namespace ns ON ns.oid=cl.relnamespace
    WHERE ns.nspname IN (current_schema(),current_schema()||'_guard',current_schema()||'_jobs') AND NOT t.tgisinternal
    UNION ALL SELECT 'function',p.proname,pg_get_functiondef(p.oid)
    FROM pg_proc p JOIN pg_namespace ns ON ns.oid=p.pronamespace WHERE ns.nspname IN (current_schema(),current_schema()||'_guard',current_schema()||'_jobs')
    ORDER BY 1,2,3`);
  const schema = (await c.query("SELECT current_schema() s")).rows[0].s;
  return JSON.stringify(result.rows).replaceAll(schema,"TEST_SCHEMA");
}
it("deploys full history empty, upgrades 1–3 through 008 then new corrections/bootstrap with pending evidence and preserves SQL-only drift inventory", async () => {
  const f = await migrationFixture();
  const reference = await database();
  try {
    const fourth = "202610250004_receipt_and_dependency_guards";
    const fifth = "202610260005_writer_function_contract";
    const sixth = "202610260006_transaction_admission";
    const seventh = "202610260007_complete_admission";
    const eighth = "202610260008_worker_fences";
    const later = await Promise.all((await readdir(`${f.directory}/migrations`)).filter(name=>name>eighth && !name.includes('.')).sort().map(async name=>({name,sql:await readFile(`${f.directory}/migrations/${name}/migration.sql`,'utf8')})));
    for(const migration of later) await rm(`${f.directory}/migrations/${migration.name}`,{recursive:true});
    const sql = await readFile(`${f.directory}/migrations/${fourth}/migration.sql`,"utf8");
    const fifthSql = await readFile(`${f.directory}/migrations/${fifth}/migration.sql`,"utf8");
    const sixthSql = await readFile(`${f.directory}/migrations/${sixth}/migration.sql`,"utf8");
    const seventhSql = await readFile(`${f.directory}/migrations/${seventh}/migration.sql`,"utf8");
    const eighthSql = await readFile(`${f.directory}/migrations/${eighth}/migration.sql`,"utf8");
    await rm(`${f.directory}/migrations/${fourth}`,{recursive:true});
    await rm(`${f.directory}/migrations/${fifth}`,{recursive:true});
    await rm(`${f.directory}/migrations/${sixth}`,{recursive:true});
    await rm(`${f.directory}/migrations/${seventh}`,{recursive:true});
    await rm(`${f.directory}/migrations/${eighth}`,{recursive:true});
    expect(f.cli("migrate","deploy").code).toBe(0);
    const ids = await seed(f.c);
    await mkdir(`${f.directory}/migrations/${fourth}`);
    await writeFile(`${f.directory}/migrations/${fourth}/migration.sql`,sql);
    expect(f.cli("migrate","deploy").code).toBe(0);
    expect((await f.c.query('SELECT current_revision_id FROM "Reservation" WHERE id=$1',[ids.reservation])).rows[0].current_revision_id).toBe(ids.revision);
    expect((await f.c.query('SELECT count(*)::int n FROM _prisma_migrations WHERE finished_at IS NOT NULL')).rows[0].n).toBe(4);
    await mkdir(`${f.directory}/migrations/${fifth}`);
    await writeFile(`${f.directory}/migrations/${fifth}/migration.sql`,fifthSql);
    expect(f.cli("migrate","deploy").code).toBe(0);
    expect((await f.c.query('SELECT current_revision_id FROM "Reservation" WHERE id=$1',[ids.reservation])).rows[0].current_revision_id).toBe(ids.revision);
    expect((await f.c.query('SELECT count(*)::int n FROM _prisma_migrations WHERE finished_at IS NOT NULL')).rows[0].n).toBe(5);
    await mkdir(`${f.directory}/migrations/${sixth}`);
    await writeFile(`${f.directory}/migrations/${sixth}/migration.sql`,sixthSql);
    expect(f.cli("migrate","deploy").code).toBe(0);
    expect((await f.c.query('SELECT count(*)::int n FROM _prisma_migrations WHERE finished_at IS NOT NULL')).rows[0].n).toBe(6);
    await mkdir(`${f.directory}/migrations/${seventh}`);
    await writeFile(`${f.directory}/migrations/${seventh}/migration.sql`,seventhSql);
    expect(f.cli("migrate","deploy").code).toBe(0);
    expect((await f.c.query('SELECT count(*)::int n FROM _prisma_migrations WHERE finished_at IS NOT NULL')).rows[0].n).toBe(7);
    await mkdir(`${f.directory}/migrations/${eighth}`);
    await writeFile(`${f.directory}/migrations/${eighth}/migration.sql`,eighthSql);
    expect(f.cli("migrate","deploy").code).toBe(0);
    expect((await f.c.query('SELECT count(*)::int n FROM _prisma_migrations WHERE finished_at IS NOT NULL')).rows[0].n).toBe(8);
    let installed=8;
    for(const migration of later) {
      await mkdir(`${f.directory}/migrations/${migration.name}`);
      await writeFile(`${f.directory}/migrations/${migration.name}/migration.sql`,migration.sql);
      expect(f.cli('migrate','deploy').code).toBe(0);
      expect((await f.c.query('SELECT count(*)::int n FROM _prisma_migrations WHERE finished_at IS NOT NULL')).rows[0].n).toBe(++installed);
    }
    expect((await f.c.query('SELECT current_revision_id FROM "Reservation" WHERE id=$1',[ids.reservation])).rows[0].current_revision_id).toBe(ids.revision);
    // Real migration enables gates even for an old cooperative writer; the
    // owner-only legacy invariant fixture disables them explicitly elsewhere.
    await expect(f.c.query('UPDATE "Listing" SET note=\'old-writer\' WHERE id=$1',[ids.listing])).rejects.toMatchObject({code:"42501"});
    const expected = await inventory(reference.c);
    expect(await inventory(f.c)).toBe(expected);
    expect(f.cli("migrate","deploy").code).toBe(0);
    expect(f.cli("db","pull","--print").code).toBe(0);
    expect(await inventory(f.c)).toBe(expected);
    // Framework deploy is not a drift repair. Explicit SQL-only catalog inventory catches it.
    await f.c.query('DROP TRIGGER validate_domain_final ON "Lot"');
    expect(await inventory(f.c)).not.toBe(expected);
    expect(f.cli("migrate","deploy").code).toBe(0);
    expect(await inventory(f.c)).not.toBe(expected);
  } finally { await f.close(); await reference.close(); }
},120000);
it("records a failed transactional migration, blocks deploy, and recovers via resolve/forward repair without data deletion", async () => {
  const f = await migrationFixture();
  try {
    expect(f.cli("migrate","deploy").code).toBe(0);
    const ids = await seed(f.c);
    const repair = "209912319999_fixture_recovery";
    await mkdir(`${f.directory}/migrations/${repair}`);
    await writeFile(`${f.directory}/migrations/${repair}/migration.sql`, 'BEGIN; CREATE TABLE "RecoveryProbe"(id int); SELECT 1/0; COMMIT;');
    expect(f.cli("migrate","deploy").code).not.toBe(0);
    expect((await f.c.query('SELECT to_regclass(\'"RecoveryProbe"\') p')).rows[0].p).toBeNull();
    expect(f.cli("migrate","deploy").code).not.toBe(0);
    expect(f.cli("migrate","resolve","--rolled-back",repair).code).toBe(0);
    await writeFile(`${f.directory}/migrations/${repair}/migration.sql`, 'BEGIN; CREATE TABLE "RecoveryProbe"(id int); COMMIT;');
    expect(f.cli("migrate","deploy").code).toBe(0);
    expect((await f.c.query('SELECT quantity FROM "Lot" WHERE id=$1',[ids.lot])).rows[0].quantity).toBe(5);
    expect((await f.c.query('SELECT rolled_back_at,finished_at FROM _prisma_migrations WHERE migration_name=$1 ORDER BY started_at',[repair])).rows).toEqual([
      {rolled_back_at:expect.any(Date),finished_at:null},{rolled_back_at:null,finished_at:expect.any(Date)},
    ]);
  } finally { await f.close(); }
},120000);
