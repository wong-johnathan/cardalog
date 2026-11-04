import {randomUUID} from 'node:crypto';
import {readFileSync,readdirSync,writeFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import pg from 'pg';
import {withSuiteGate,waitForQuietWindow} from '../../../scripts/run-suite.mjs';
import {withDisposablePostgres} from '../../../scripts/disposable-postgres.mjs';
const result={check:'001-024 populated upgrade versus fresh 001-025 catalogue',steps:[]};
await withSuiteGate(async()=>{
 await waitForQuietWindow();
 await withDisposablePostgres({...process.env,TEST_DATABASE_URL:undefined,CARDALOG_DISPOSABLE_DB:'1'},async url=>{
  const c=new pg.Client({connectionString:url});await c.connect();
  const old='parity_'+randomUUID().replaceAll('-',''),fresh='parity_'+randomUUID().replaceAll('-','');
  const q=s=>'"'+s.replaceAll('"','""')+'"';
  const migrations=readdirSync('prisma/migrations').filter(n=>/^\d/.test(n)).sort();assert.equal(migrations.length,25);
  async function install(schema,limit){await c.query('CREATE SCHEMA '+q(schema));await c.query('SET search_path TO '+q(schema));for(const name of migrations.slice(0,limit))await c.query(readFileSync('prisma/migrations/'+name+'/migration.sql','utf8'));}
  async function snapshot(schema){
   await c.query('SET search_path TO '+q(schema));const scopes=[schema,schema+'_guard',schema+'_jobs'];const rows={};
   const queries={
    columns:`SELECT n.nspname,c.relname,a.attnum,a.attname,format_type(a.atttypid,a.atttypmod) type,a.attnotnull,pg_get_expr(d.adbin,d.adrelid) default_expr,a.attidentity,a.attgenerated,a.attacl::text FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace JOIN pg_attribute a ON a.attrelid=c.oid LEFT JOIN pg_attrdef d ON d.adrelid=c.oid AND d.adnum=a.attnum WHERE n.nspname=ANY($1) AND c.relkind IN ('r','v','p') AND a.attnum>0 AND NOT a.attisdropped ORDER BY 1,2,3`,
    constraints:`SELECT n.nspname,c.conname,pg_get_constraintdef(c.oid) definition,c.convalidated FROM pg_constraint c JOIN pg_namespace n ON n.oid=c.connamespace WHERE n.nspname=ANY($1) ORDER BY 1,2`,
    functions:`SELECT n.nspname,p.proname,pg_get_function_identity_arguments(p.oid) args,p.prosrc,p.prosecdef,p.provolatile,p.proconfig,pg_get_userbyid(p.proowner) owner,p.proacl::text FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname=ANY($1) ORDER BY 1,2,3`,
    indexes:`SELECT schemaname,tablename,indexname,indexdef FROM pg_indexes WHERE schemaname=ANY($1) ORDER BY 1,2,3`,
    triggers:`SELECT n.nspname,c.relname,t.tgname,pg_get_triggerdef(t.oid) definition,t.tgenabled FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=ANY($1) AND NOT t.tgisinternal ORDER BY 1,2,3`,
    relations:`SELECT n.nspname,c.relname,c.relkind,pg_get_userbyid(c.relowner) owner,c.relacl::text,CASE WHEN c.relkind='v' THEN pg_get_viewdef(c.oid) END viewdef FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=ANY($1) ORDER BY 1,2`,
    namespaces:`SELECT nspname,pg_get_userbyid(nspowner) owner,nspacl::text FROM pg_namespace WHERE nspname=ANY($1) ORDER BY 1`,
    types:`SELECT n.nspname,t.typname,pg_get_userbyid(t.typowner) owner,t.typacl::text FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace WHERE n.nspname=ANY($1) ORDER BY 1,2`,
    enums:`SELECT n.nspname,t.typname,e.enumsortorder,e.enumlabel FROM pg_enum e JOIN pg_type t ON t.oid=e.enumtypid JOIN pg_namespace n ON n.oid=t.typnamespace WHERE n.nspname=ANY($1) ORDER BY 1,2,3`,
    default_acls:`SELECT n.nspname,pg_get_userbyid(d.defaclrole) owner,d.defaclobjtype,d.defaclacl::text FROM pg_default_acl d JOIN pg_namespace n ON n.oid=d.defaclnamespace WHERE n.nspname=ANY($1) ORDER BY 1,2,3`
   };
   for(const [key,sql] of Object.entries(queries))rows[key]=(await c.query(sql,[scopes])).rows;
   return JSON.stringify(rows).replaceAll(schema,'@schema@');
  }
  try{
   await install(old,24);
   // Migrator-only synthetic pre-upgrade row. Runtime DML is not authorized.
   const id=randomUUID();await c.query('ALTER TABLE "User" DISABLE TRIGGER guard_admit');await c.query('INSERT INTO "User"(id) VALUES($1)',[id]);await c.query('ALTER TABLE "User" ENABLE TRIGGER guard_admit');
   const before=(await c.query('SELECT to_jsonb(u) row FROM "User" u')).rows;
   await c.query(readFileSync('prisma/migrations/'+migrations[24]+'/migration.sql','utf8'));
   assert.deepEqual((await c.query('SELECT to_jsonb(u) row FROM "User" u')).rows,before);
   await install(fresh,25);
   const upgraded=await snapshot(old),installed=await snapshot(fresh);assert.equal(upgraded,installed);
   result.steps.push({catalogue_parity:true,preserved_user_rows:1,surfaces:Object.keys(JSON.parse(upgraded)),counts:Object.fromEntries(Object.entries(JSON.parse(upgraded)).map(([k,v])=>[k,v.length]))});
   for(const sql of ['CREATE INDEX parity_probe ON "WorkerJob"(status)','ALTER TABLE "WorkerJob" ALTER COLUMN retries SET DEFAULT 4','ALTER TABLE "WorkerJob" DISABLE TRIGGER guard_admit','GRANT SELECT ON "WorkerJob" TO PUBLIC','GRANT EXECUTE ON FUNCTION retention_read_v1(uuid,uuid,uuid) TO PUBLIC']){
    await c.query('SET search_path TO '+q(old));await c.query('BEGIN');try{await c.query(sql);assert.notEqual(await snapshot(old),upgraded);}finally{await c.query('ROLLBACK');}assert.equal(await snapshot(old),upgraded);
   }
   result.steps.push({sensitivity_controls:5,passed:true});result.exit=0;console.log(JSON.stringify(result,null,2));
  }finally{await c.query('ROLLBACK');for(const schema of [old,fresh])for(const s of [schema,schema+'_guard',schema+'_jobs'])await c.query('DROP SCHEMA IF EXISTS '+q(s)+' CASCADE');await c.end();}
 });
});
writeFileSync(process.env.B8_PARITY_OUTPUT ?? 'docs/b8/evidence/integration-parity.json',JSON.stringify(result,null,2)+'\n');
