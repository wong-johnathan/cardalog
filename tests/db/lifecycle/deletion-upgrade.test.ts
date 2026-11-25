import {randomUUID} from 'node:crypto';
import {readFile,readdir} from 'node:fs/promises';
import pg from 'pg';
import {expect,test} from 'vitest';
import {seed} from '../schema/fixtures';
import {completionFixture} from '../schema/completion-fixture';
import {deletionEntries,deletionInternals} from '../../../prisma/deletion-contract';
test('seeded 001-024 upgrade to 025 preserves terminal business bytes and installs closed entries',async()=>{
 const c=new pg.Client({connectionString:process.env.TEST_DATABASE_URL});await c.connect();const schema=`test_${randomUUID().replaceAll('-','')}`;
 try {
  await c.query(`CREATE SCHEMA "${schema}"`);await c.query(`SET search_path="${schema}"`);
  const migrations=(await readdir('prisma/migrations')).filter(n=>!n.includes('.')).sort();
  const through025=migrations.filter(n=>n.slice(8,12)<='0025');expect(through025).toHaveLength(25);
  for(const name of through025.slice(0,24)) await c.query(await readFile(`prisma/migrations/${name}/migration.sql`,'utf8'));
  const ids=await seed(c);
  // Migrator-only synthetic history, never runtime authority. Restore all
  // admission gates before the upgrade, just like the shared schema fixture.
  for(const {tablename} of (await c.query('SELECT tablename FROM pg_tables WHERE schemaname=$1',[schema])).rows) await c.query(`ALTER TABLE "${tablename}" DISABLE TRIGGER guard_admit`);
  await c.query('ALTER TABLE "MutationReceipt" DISABLE TRIGGER guard_fresh_receipt');
  await c.query('BEGIN');await completionFixture(c,ids);await c.query('COMMIT');
  for(const {tablename} of (await c.query('SELECT tablename FROM pg_tables WHERE schemaname=$1',[schema])).rows) await c.query(`ALTER TABLE "${tablename}" ENABLE TRIGGER guard_admit`);
  await c.query('ALTER TABLE "MutationReceipt" ENABLE TRIGGER guard_fresh_receipt');
  const snapshot=async()=>{
   const result:Record<string,unknown>={};for(const table of ['User','Lot','Reservation','ReservationRevision','ReservationAllocation','Transfer','SaleAllocation','LedgerEntry','MutationReceipt']) result[table]=(await c.query(`SELECT jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)::text) rows FROM "${table}" t`)).rows[0].rows;return result;
  };
  const before=await snapshot();await c.query(await readFile(`prisma/migrations/${through025[24]}/migration.sql`,'utf8'));expect(await snapshot()).toEqual(before);
  expect((await c.query(`SELECT to_regprocedure('deletion_project_v1(uuid,uuid,bigint,bigint,integer,jsonb)') IS NOT NULL installed`)).rows[0].installed).toBe(true);
  for(const signature of [...deletionEntries.filter((signature)=>!['listing_photo_remove_enqueue_v1','listing_photo_reconcile_v1','listing_photo_pending_retire_v1','retention_authorize_object_cleanup_v1','retention_authorize_object_cleanup_v2','retention_replay_object_cleanup_v1','retention_finish_pending_upload_cleanup_verified_v1','retention_finish_object_cleanup_verified_v1','retention_report_object_cleanup_v1'].some((name)=>signature.startsWith(name))),...deletionInternals]) {
   expect((await c.query('SELECT to_regprocedure($1) IS NOT NULL installed',[signature])).rows[0].installed,signature).toBe(true);
  }
  for(const table of ['RetentionReadAudit','RetentionInventorySeal','RestoreSuppression']) {
   expect((await c.query('SELECT to_regclass($1) IS NOT NULL installed',[`"${table}"`])).rows[0].installed,table).toBe(true);
  }
  expect((await c.query(`SELECT pg_get_viewdef('"ReadableRetainedEvidence"'::regclass) definition`)).rows[0].definition).toContain('clock_timestamp()');
 } finally {await c.query('ROLLBACK');for(const s of [schema,schema+'_guard',schema+'_jobs'])await c.query(`DROP SCHEMA IF EXISTS "${s}" CASCADE`);await c.end();}
});
