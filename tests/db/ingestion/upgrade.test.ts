import { randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import pg from "pg";
import { expect, it } from "vitest";

it("upgrades populated 001–021 registries/jobs, validates all old enum values, and matches a fresh 001–022 schema", async () => {
  const c = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL }); await c.connect();
  const old = `up_${randomUUID().replaceAll("-", "")}`, fresh = `fr_${randomUUID().replaceAll("-", "")}`;
  const migrations = (await readdir("prisma/migrations")).filter(n => !n.includes(".")).sort();
  const recipes = ['LISTING','ADJUSTMENT','OUTBOX','COMPLETE','AUTH_REGISTER','SUBJECT_INIT','SUBJECT_EFFECT','DEAL','COST_RECONCILE','DISABLE_CLEANUP','INVENTORY','ADJUST','CANCEL','FINANCIAL_CORRECTION','SESSION_LOGIN','SESSION_LOGOUT','TOKEN_ISSUE','PASSWORD_RESET','PASSWORD_CHANGE','TOKEN_CONSUME','PREFERENCES','MESSAGE','TRUST','REPORT','MODERATION'];
  try {
    for (const schema of [old, fresh]) {
      await c.query(`CREATE SCHEMA "${schema}"`); await c.query(`SET search_path TO "${schema}"`);
      for (const migration of migrations) {
        if (schema === old && migration.includes("022")) {
          await c.query(`INSERT INTO "${schema}_jobs".capability VALUES('fixture_upgrade','auto-transfer.v1','auto-transfer','fixture-target')`);
          await c.query(`INSERT INTO "${schema}_guard".command SELECT 'fixture_upgrade',r||'.v1',r,1 FROM unnest($1::text[]) r`, [recipes]);
          await c.query('ALTER TABLE "WorkerJob" DISABLE TRIGGER guard_admit');
          await c.query('INSERT INTO "WorkerJob"(id,kind,source,run_id,status) VALUES($1,\'auto-transfer\',\'fixture-target\',$2,\'RUNNING\')', [randomUUID(), randomUUID()]);
          await c.query('ALTER TABLE "WorkerJob" ENABLE TRIGGER guard_admit');
        }
        await c.query(await readFile(`prisma/migrations/${migration}/migration.sql`, "utf8"));
      }
    }
    await c.query(`SET search_path TO "${old}"`);
    expect((await c.query(`SELECT recipe FROM "${old}_guard".command ORDER BY recipe`)).rows.map(r => r.recipe)).toEqual([...recipes].sort());
    expect((await c.query(`SELECT service,kind FROM "${old}_jobs".capability`)).rows).toEqual([{ service: "auto-transfer.v1", kind: "auto-transfer" }]);
    expect((await c.query('SELECT count(*)::int n FROM "WorkerJob"')).rows[0]!.n).toBe(1);
    for (const schema of [old, fresh]) expect((await c.query(`SELECT bool_and(convalidated) valid FROM pg_constraint WHERE connamespace IN (SELECT oid FROM pg_namespace WHERE nspname=ANY($1)) AND contype='c'`, [[schema, `${schema}_jobs`, `${schema}_guard`]])).rows[0]!.valid).toBe(true);
    async function snapshot(schema: string) {
      await c.query(`SET search_path TO "${schema}"`);
      const rows = (await c.query(`SELECT n.nspname scope,c.relname,t.attname,t.atttypid::regtype::text type,t.attnotnull,t.attnum FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace JOIN pg_attribute t ON t.attrelid=c.oid WHERE n.nspname=ANY($1) AND c.relkind IN ('r','v') AND t.attnum>0 AND NOT t.attisdropped ORDER BY 1,2,6`, [[schema, `${schema}_guard`, `${schema}_jobs`]])).rows;
      const checks = (await c.query(`SELECT n.nspname scope,c.conname,pg_get_constraintdef(c.oid) definition,c.convalidated FROM pg_constraint c JOIN pg_namespace n ON n.oid=c.connamespace WHERE n.nspname=ANY($1) ORDER BY 1,2`, [[schema, `${schema}_guard`, `${schema}_jobs`]])).rows;
      const functions = (await c.query(`SELECT n.nspname scope,p.proname,pg_get_function_identity_arguments(p.oid) args,p.prosrc body,p.prosecdef,p.provolatile,p.proconfig FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname=ANY($1) ORDER BY 1,2,3`, [[schema, `${schema}_guard`, `${schema}_jobs`]])).rows;
      return JSON.stringify({ rows, checks, functions }).replaceAll(schema, "@schema@");
    }
    expect(await snapshot(old)).toBe(await snapshot(fresh));
    console.info("INGESTION_UPGRADE", JSON.stringify({ old_recipes_preserved: recipes.length, old_capabilities: 1, old_jobs: 1, all_checks_validated: true, fresh_upgrade_catalogue_equal: true }));
  } finally {
    for (const schema of [old, fresh]) for (const name of [schema, `${schema}_guard`, `${schema}_jobs`]) await c.query(`DROP SCHEMA IF EXISTS "${name}" CASCADE`);
    await c.end();
  }
});
