import { createHash } from 'node:crypto';
import type pg from 'pg';
import frozen from './function-body-contract.json';
import repair019 from './function-body-contract-019.json';
import repair020 from './function-body-contract-020.json';
import repair021 from './function-body-contract-021.json';
import repair022 from './function-body-contract-022.json';
import repair024 from './function-body-contract-024.json';
import repair025 from './function-body-contract-025.json';
import repair027 from './function-body-contract-027.json';
import repair030 from './function-body-contract-030.json';
import repair028 from './function-body-contract-028.json';

type Attributes={result:string;language:string;kind:string;strict:boolean;leakproof:boolean;parallel:string;body_sha256:string};
// Migrator-side drift check, not an authorization API. Schema placeholders bind
// the exact installed 001-015 bodies without learning a new baseline from a
// potentially drifted live database. Updating migrations requires explicit
// review of this frozen contract as well as the structural/ACL inventories.
export async function assertFunctionBodies(c:pg.Client,schema:string) {
  const normalize=(value:string)=>value.replaceAll(`${schema}_guard`,'@guard@').replaceAll(`${schema}_jobs`,'@jobs@').replaceAll(schema,'@app@');
  const rows=(await c.query<{scope:string;signature:string;body:string;result:string;language:string;kind:string;strict:boolean;leakproof:boolean;parallel:string}>(`SELECT CASE n.nspname WHEN $1 THEN 'app' WHEN $2 THEN 'guard' ELSE 'jobs' END scope,
    p.proname||'('||pg_catalog.oidvectortypes(p.proargtypes)||')' signature,p.prosrc body,pg_catalog.pg_get_function_result(p.oid) result,l.lanname language,p.prokind::text kind,p.proisstrict strict,p.proleakproof leakproof,p.proparallel::text parallel
    FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace JOIN pg_catalog.pg_language l ON l.oid=p.prolang WHERE n.nspname IN ($1,$2,$3)`,[schema,`${schema}_guard`,`${schema}_jobs`])).rows;
  // Additive versioned repair; historical hashes stay recorded, but only the
  // latest approved body is accepted on the fully migrated installation.
  const contract:Readonly<Record<string,Attributes>>={...frozen,...repair019,...repair020,...repair021,...repair022,...repair024,...repair025,...repair027,...repair028,...repair030};
  for(const {scope,signature,body,...attrs} of rows) {
    const key=`${scope}.${normalize(signature).replaceAll(' ','')}`;
    const expected=contract[key];
    // Unknown/missing routines retain the existing provisioner's precise
    // inventory failure classification. This closes same-signature changes.
    if(!expected)continue;
    if(attrs.language!==expected.language || attrs.kind!==expected.kind || attrs.strict!==expected.strict || attrs.leakproof!==expected.leakproof || attrs.parallel!==expected.parallel || normalize(attrs.result)!==expected.result || createHash('sha256').update(normalize(body)).digest('hex')!==expected.body_sha256)throw new Error('FUNCTION_BODY_DRIFT');
  }
}
