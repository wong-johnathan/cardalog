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
      const scopes = [schema, `${schema}_guard`, `${schema}_jobs`];
      const rows = (await c.query(`SELECT n.nspname scope,c.relname,t.attname,format_type(t.atttypid,t.atttypmod) type,t.attnotnull,t.attnum,pg_get_expr(d.adbin,d.adrelid) default_expression,t.attidentity,t.attgenerated,t.attacl::text FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace JOIN pg_attribute t ON t.attrelid=c.oid LEFT JOIN pg_attrdef d ON d.adrelid=c.oid AND d.adnum=t.attnum WHERE n.nspname=ANY($1) AND c.relkind IN ('r','v','p') AND t.attnum>0 AND NOT t.attisdropped ORDER BY 1,2,6`, [scopes])).rows;
      const checks = (await c.query(`SELECT n.nspname scope,c.conname,pg_get_constraintdef(c.oid) definition,c.convalidated FROM pg_constraint c JOIN pg_namespace n ON n.oid=c.connamespace WHERE n.nspname=ANY($1) ORDER BY 1,2`, [[schema, `${schema}_guard`, `${schema}_jobs`]])).rows;
      const functions = (await c.query(`SELECT n.nspname scope,p.proname,pg_get_function_identity_arguments(p.oid) args,p.prosrc body,p.prosecdef,p.provolatile,p.proconfig,pg_get_userbyid(p.proowner) owner,p.proacl::text FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname=ANY($1) ORDER BY 1,2,3`, [scopes])).rows;
      const indexes = (await c.query(`SELECT schemaname,tablename,indexname,indexdef FROM pg_indexes WHERE schemaname=ANY($1) ORDER BY 1,2,3`, [scopes])).rows;
      const triggers = (await c.query(`SELECT n.nspname scope,c.relname,t.tgname,pg_get_triggerdef(t.oid) definition,t.tgenabled FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=ANY($1) AND NOT t.tgisinternal ORDER BY 1,2,3`, [scopes])).rows;
      const relations = (await c.query(`SELECT n.nspname scope,c.relname,c.relkind,pg_get_userbyid(c.relowner) owner,c.relacl::text FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=ANY($1) ORDER BY 1,2`, [scopes])).rows;
      const namespaces = (await c.query(`SELECT nspname,pg_get_userbyid(nspowner) owner,nspacl::text FROM pg_namespace WHERE nspname=ANY($1) ORDER BY 1`, [scopes])).rows;
      const types = (await c.query(`SELECT n.nspname scope,t.typname,pg_get_userbyid(t.typowner) owner,t.typacl::text FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace WHERE n.nspname=ANY($1) ORDER BY 1,2`, [scopes])).rows;
      const defaultAcls = (await c.query(`SELECT n.nspname scope,pg_get_userbyid(d.defaclrole) owner,d.defaclobjtype,d.defaclacl::text FROM pg_default_acl d JOIN pg_namespace n ON n.oid=d.defaclnamespace WHERE n.nspname=ANY($1) ORDER BY 1,2,3`, [scopes])).rows;
      return JSON.stringify({ rows, checks, functions, indexes, triggers, relations, namespaces, types, defaultAcls }).replaceAll(schema, "@schema@");
    }
    expect(await snapshot(old)).toBe(await snapshot(fresh));
    // Sensitivity controls: independently perturb each newly covered surface in
    // this disposable schema, prove parity detects it, then restore by rollback.
    const baseline = await snapshot(old);
    for (const sql of [
      'CREATE INDEX parity_probe ON "WorkerJob"(status)',
      'ALTER TABLE "WorkerJob" ALTER COLUMN retries SET DEFAULT 4',
      'ALTER TABLE "WorkerJob" DISABLE TRIGGER guard_admit',
      'ALTER TABLE "WorkerJob" OWNER TO pg_database_owner',
      'GRANT SELECT ON "WorkerJob" TO PUBLIC',
      'GRANT EXECUTE ON FUNCTION seal_ingestion_v1(uuid) TO PUBLIC',
    ]) {
      await c.query(`SET search_path TO "${old}"`);
      await c.query("BEGIN");
      try { await c.query(sql); expect(await snapshot(old), sql).not.toBe(baseline); }
      finally { await c.query("ROLLBACK"); }
      expect(await snapshot(old)).toBe(baseline);
    }
    console.info("INGESTION_UPGRADE", JSON.stringify({ old_recipes_preserved: recipes.length, old_capabilities: 1, old_jobs: 1, all_checks_validated: true, fresh_upgrade_catalogue_equal: true }));
  } finally {
    for (const schema of [old, fresh]) for (const name of [schema, `${schema}_guard`, `${schema}_jobs`]) await c.query(`DROP SCHEMA IF EXISTS "${name}" CASCADE`);
    await c.end();
  }
});
