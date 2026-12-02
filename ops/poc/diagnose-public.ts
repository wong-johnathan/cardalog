import pg from 'pg';
import { readdir,readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
const c=new pg.Client({connectionString:process.env.TEST_DATABASE_URL});await c.connect();
try {
 for(const m of (await readdir('prisma/migrations')).sort().filter(n=>!n.includes('.'))) await c.query(await readFile(`prisma/migrations/${m}/migration.sql`,'utf8'));
 const names=['function-body-contract.json','function-body-contract-019.json','function-body-contract-020.json','function-body-contract-021.json','function-body-contract-022.json','function-body-contract-024.json','function-body-contract-025.json','function-body-contract-027.json','function-body-contract-028.json','function-body-contract-030.json'];
 let expected:Record<string,{body_sha256:string;result:string}>={};for(const name of names) expected={...expected,...JSON.parse(await readFile(`prisma/${name}`,'utf8'))};
 const norm=(v:string)=>v.replaceAll('public_guard','@guard@').replaceAll('public_jobs','@jobs@').replaceAll('public','@app@');
 const rows=(await c.query(`SELECT CASE n.nspname WHEN 'public' THEN 'app' WHEN 'public_guard' THEN 'guard' ELSE 'jobs' END scope,p.proname||'('||oidvectortypes(p.proargtypes)||')' sig,p.prosrc body,pg_get_function_result(p.oid) result FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname IN ('public','public_guard','public_jobs')`)).rows;
 for(const row of rows) {const key=`${row.scope}.${norm(row.sig).replaceAll(' ','')}`;const e=expected[key];if(e && (e.body_sha256!==createHash('sha256').update(norm(row.body)).digest('hex')||e.result!==norm(row.result))) console.log(JSON.stringify({key,expected_hash:e.body_sha256,actual_hash:createHash('sha256').update(norm(row.body)).digest('hex'),column_normalization_collision:row.body.includes('profile_public')||row.body.includes('inventory_public'),expected_result:e.result,actual_result:norm(row.result)}));}
} finally {await c.end();}
