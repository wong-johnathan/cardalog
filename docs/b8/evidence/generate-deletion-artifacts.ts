// Migrator-only generator, runs exclusively on a fresh disposable database.
// Never learns a baseline from a production or runtime connection.
import { writeFile } from 'node:fs/promises';
import frozen from '../../../prisma/protected-objects.json';
import { database } from '../../../tests/db/schema/fixtures';
const db = await database();
try {
  const rows = (await db.c.query<{name:string;kind:string;columns:string[]}>(`SELECT r.relname name,r.relkind::text kind,
    ARRAY(SELECT attname::text FROM pg_attribute WHERE attrelid=r.oid AND attnum>0 AND NOT attisdropped ORDER BY attname) columns
    FROM pg_class r JOIN pg_namespace n ON n.oid=r.relnamespace WHERE n.nspname=$1 AND r.relkind IN ('r','v') ORDER BY r.relname`, [db.schema])).rows;
  const old: Record<string,{kind:string;columns:string[]}> = frozen;
  const changed = Object.fromEntries(rows.filter(r => JSON.stringify({kind:r.kind,columns:r.columns}) !== JSON.stringify(old[r.name])).map(({name,...value}) => [name,value]));
  await writeFile('prisma/protected-objects-025.json', JSON.stringify(changed,null,2)+'\n');
  const normalize=(s:string)=>s.replaceAll(`${db.schema}_guard`,'@guard@').replaceAll(`${db.schema}_jobs`,'@jobs@').replaceAll(db.schema,'@app@');
  const { createHash } = await import('node:crypto');
  const bodies=(await db.c.query<{scope:string;signature:string;body:string;result:string;language:string;kind:string;strict:boolean;leakproof:boolean;parallel:string}>(`SELECT CASE n.nspname WHEN $1 THEN 'app' WHEN $2 THEN 'guard' ELSE 'jobs' END scope,
    p.proname||'('||oidvectortypes(p.proargtypes)||')' signature,p.prosrc body,pg_get_function_result(p.oid) result,l.lanname language,p.prokind::text kind,p.proisstrict strict,p.proleakproof leakproof,p.proparallel::text parallel
    FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace JOIN pg_language l ON l.oid=p.prolang WHERE n.nspname IN ($1,$2,$3)`,[db.schema,`${db.schema}_guard`,`${db.schema}_jobs`])).rows;
  const entries=Object.fromEntries(bodies.map(({scope,signature,body,result,...attrs})=>[`${scope}.${normalize(signature).replaceAll(' ','')}`,{result:normalize(result),...attrs,body_sha256:createHash('sha256').update(normalize(body)).digest('hex')}]));
  // Additive latest snapshot: historical manifests remain immutable.
  await writeFile('prisma/function-body-contract-025.json', JSON.stringify(entries,null,2)+'\n');
  console.info('Generated additive 025 object/body manifests from PostgreSQL', (await db.c.query('SHOW server_version_num')).rows[0]);
} finally { await db.close(); }
