import { randomUUID } from 'node:crypto';
import { readFile,readdir } from 'node:fs/promises';
import pg from 'pg';
import { expect,test } from 'vitest';
import { seed } from './fixtures';
import { runtimeFixture } from '../transactions/runtime-fixture';
import { provisionGuardOwner } from '../../../prisma/provision-guard-owner';

test('seeded pre012 history upgrades through every later migration without changing pending pointers, costs or receipts',async()=>{
  const schema=`test_${randomUUID().replaceAll('-','')}`;
  const c=new pg.Client({connectionString:process.env.TEST_DATABASE_URL});await c.connect();
  try {
    await c.query(`CREATE SCHEMA "${schema}"`);await c.query(`SET search_path="${schema}"`);
    const migrations=(await readdir('prisma/migrations')).filter(n=>!n.includes('.')).sort();
    for(const name of migrations.slice(0,11))await c.query(await readFile(`prisma/migrations/${name}/migration.sql`,'utf8'));
    const ids=await seed(c);
    const snapshot=async()=>{
      const result:Record<string,unknown>={};
      for(const table of ['User','Lot','Listing','Reservation','ReservationRevision','ReservationAllocation','MutationPrincipal','MutationReceipt','StockVersion'])result[table]=(await c.query(`SELECT jsonb_agg(j ORDER BY j::text) rows FROM (SELECT to_jsonb(t) j FROM "${table}" t) q`)).rows[0].rows;
      return result;
    };
    const before=await snapshot();
    for(const name of migrations.slice(11))await c.query(await readFile(`prisma/migrations/${name}/migration.sql`,'utf8'));
    expect(await snapshot()).toEqual(before);
    expect((await c.query('SELECT original_revision_id,current_revision_id FROM "Reservation" WHERE id=$1',[ids.reservation])).rows).toEqual([{original_revision_id:ids.revision,current_revision_id:ids.revision}]);
    await c.query('BEGIN');await c.query('SET CONSTRAINTS ALL IMMEDIATE');await c.query('COMMIT');
    // 025 adds nine original relations plus three r3 audited retention/restore
    // relations; 027 adds immutable replay audit and verified finish evidence;
    // 028 adds the pending-upload cleanup barrier.
    expect((await c.query(`SELECT count(*)::int n FROM pg_trigger t JOIN pg_class r ON r.oid=t.tgrelid JOIN pg_namespace n ON n.oid=r.relnamespace WHERE n.nspname=$1 AND tgname='guard_admit' AND tgenabled='O'`,[schema])).rows[0].n).toBe(57);
    expect((await c.query(`SELECT r.relname FROM pg_trigger t JOIN pg_class r ON r.oid=t.tgrelid JOIN pg_namespace n ON n.oid=r.relnamespace WHERE n.nspname=$1 AND tgname='guard_admit' AND tgenabled='O' AND r.relname=ANY($2::text[]) ORDER BY r.relname`,[schema,['RetentionReadAudit','RetentionInventorySeal','RestoreSuppression','PhysicalCleanupReplayAudit','PhysicalCleanupObjectFinishEvidence','PhysicalCleanupPendingUploadBarrier']])).rows.map(r=>r.relname)).toEqual(['PhysicalCleanupObjectFinishEvidence','PhysicalCleanupPendingUploadBarrier','PhysicalCleanupReplayAudit','RestoreSuppression','RetentionInventorySeal','RetentionReadAudit']);
  }finally{
    await c.query('ROLLBACK');for(const name of [schema,`${schema}_guard`,`${schema}_jobs`])await c.query(`DROP SCHEMA IF EXISTS "${name}" CASCADE`);await c.end();
  }
});

test('late owner-role collision rolls ownership and temporary CREATE back; original exact owner can retry',async()=>{
  const f=await runtimeFixture();try {
    const snapshot=async()=>(await f.db.c.query(`SELECT n.nspname,p.proname,pg_get_userbyid(p.proowner) owner FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname=ANY($1::text[]) ORDER BY 1,2`,[[f.db.schema,`${f.db.schema}_guard`,`${f.db.schema}_jobs`]])).rows;
    const before=await snapshot();
    await expect(provisionGuardOwner(f.db.c,f.db.schema,f.validators.domain)).rejects.toThrow('GUARD_COLUMN_DRIFT');
    expect(await snapshot()).toEqual(before);
    expect((await f.db.c.query(`SELECT has_schema_privilege($1,$2,'CREATE') allowed`,[f.validators.domain,f.db.schema])).rows[0].allowed).toBe(false);
    await provisionGuardOwner(f.db.c,f.db.schema,f.guard);expect(await snapshot()).toEqual(before);
  }finally{await f.close();}
});
