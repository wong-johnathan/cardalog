import { randomUUID } from "node:crypto";
import { readFile,readdir } from "node:fs/promises";
import pg from "pg";
import { expect,test } from "vitest";

test('012 upgrade revokes renamed wrapper grants at both private helper boundaries',async()=>{
  const schema=`test_${randomUUID().replaceAll('-','')}`,role=`upgrade_${randomUUID().replaceAll('-','')}`;
  const c=new pg.Client({connectionString:process.env.TEST_DATABASE_URL});await c.connect();
  try {
    await c.query(`CREATE SCHEMA "${schema}"`);await c.query(`SET search_path="${schema}"`);
    await c.query(`CREATE ROLE "${role}" NOLOGIN NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS`);
    const migrations=(await readdir('prisma/migrations')).filter(n=>!n.includes('.')).sort();
    for(const name of migrations) {
      if(name.includes('0013_')||name.includes('0014_')) await c.query(`GRANT EXECUTE ON FUNCTION prepare_write_v1() TO "${role}"`);
      await c.query(await readFile(`prisma/migrations/${name}/migration.sql`,'utf8'));
      if(name.includes('0013_')||name.includes('0014_')) {
        const helper=name.includes('0013_')?'prepare_stock_domain_v1':'prepare_deal_domain_v1';
        expect((await c.query('SELECT has_function_privilege($1,$2,\'EXECUTE\') allowed',[role,`"${schema}".${helper}()`])).rows[0].allowed).toBe(false);
      }
    }
    expect(migrations.some(n=>n.includes('0015_'))).toBe(true);
  }finally {
    await c.query('ROLLBACK');await c.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);await c.query(`DROP SCHEMA IF EXISTS "${schema}_guard" CASCADE`);await c.query(`DROP SCHEMA IF EXISTS "${schema}_jobs" CASCADE`);
    await c.query(`DROP OWNED BY "${role}"`);await c.query(`DROP ROLE "${role}"`);await c.end();
  }
});
