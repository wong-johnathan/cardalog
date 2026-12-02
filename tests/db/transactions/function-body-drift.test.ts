import { createHash } from 'node:crypto';
import { mkdir,readFile,writeFile } from 'node:fs/promises';
import { expect,test } from 'vitest';
import { runtimeFixture } from './runtime-fixture';
import { provisionGuardOwner } from '../../../prisma/provision-guard-owner';
import { assertFunctionBodies } from '../../../prisma/function-body-contract';
import frozen from '../../../prisma/function-body-contract.json';
import repair019 from '../../../prisma/function-body-contract-019.json';
import repair020 from '../../../prisma/function-body-contract-020.json';
import repair021 from '../../../prisma/function-body-contract-021.json';
import repair022 from '../../../prisma/function-body-contract-022.json';
import repair024 from '../../../prisma/function-body-contract-024.json';
import repair025 from '../../../prisma/function-body-contract-025.json';
import repair027 from '../../../prisma/function-body-contract-027.json';
import repair030 from '../../../prisma/function-body-contract-030.json';
import repair028 from '../../../prisma/function-body-contract-028.json';

test('same-signature same-ACL privileged body replacement fails closed provisioning',async()=>{
  const f=await runtimeFixture();try {
    const rows=(await f.db.c.query<{scope:string;signature:string;body:string;result:string;language:string;kind:string;strict:boolean;leakproof:boolean;parallel:string}>(`SELECT CASE n.nspname WHEN $1 THEN 'app' WHEN $2 THEN 'guard' ELSE 'jobs' END scope,
      p.proname||'('||pg_catalog.oidvectortypes(p.proargtypes)||')' signature,p.prosrc body,pg_catalog.pg_get_function_result(p.oid) result,l.lanname language,p.prokind::text kind,p.proisstrict strict,p.proleakproof leakproof,p.proparallel::text parallel
      FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace JOIN pg_language l ON l.oid=p.prolang WHERE n.nspname IN ($1,$2,$3) ORDER BY 1,2`,[f.db.schema,`${f.db.schema}_guard`,`${f.db.schema}_jobs`])).rows;
    const normalize=(value:string)=>value.replaceAll(`${f.db.schema}_guard`,'@guard@').replaceAll(`${f.db.schema}_jobs`,'@jobs@').replaceAll(f.db.schema,'@app@');
    const contract=Object.fromEntries(rows.map(({scope,signature,body,...attrs})=>[`${scope}.${normalize(signature).replaceAll(' ','')}`,{...attrs,result:normalize(attrs.result),body_sha256:createHash('sha256').update(normalize(body)).digest('hex')}]));
    expect(contract).toEqual({...frozen,...repair019,...repair020,...repair021,...repair022,...repair024,...repair025,...repair027,...repair028,...repair030});
    await mkdir('.verification',{recursive:true});await writeFile('.verification/function-body-contract.json',JSON.stringify(contract,null,2)+'\n');
    // Preserve argument names from installed signature via pg_get_functiondef;
    // replace only prosrc, retaining signature/owner/ACL/path/security metadata.
    const definition=(await f.db.c.query(`SELECT pg_get_functiondef($1::regprocedure) ddl`,[`"${f.db.schema}".enter_cost_v1(text,uuid,uuid,uuid,uuid,uuid,text,text,uuid)`])).rows[0].ddl as string;
    const replacement=definition.replace(/AS \$function\$[\s\S]*\$function\$/,"AS $function$ BEGIN RETURN pg_catalog.gen_random_uuid(); END $function$");
    expect(replacement).not.toBe(definition);await f.db.c.query(replacement);
    await expect(provisionGuardOwner(f.db.c,f.db.schema,f.guard)).rejects.toThrow('FUNCTION_BODY_DRIFT');
  }finally{await f.close();}
});

test('every final installed routine signature is bound to its frozen body and parser attributes, with transactional restoration',async()=>{
  const f=await runtimeFixture();try {
    const routines=(await f.db.c.query<{ddl:string}>(`SELECT pg_get_functiondef(p.oid) ddl FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname=ANY($1::text[]) ORDER BY n.nspname,p.proname`,[[f.db.schema,`${f.db.schema}_guard`,`${f.db.schema}_jobs`]])).rows;
    expect(routines.length).toBe(Object.keys({...frozen,...repair019,...repair020,...repair021,...repair022,...repair024,...repair025,...repair027,...repair028,...repair030}).length);
    await f.db.c.query('BEGIN');
    let reached=0;
    for(const {ddl} of routines) {
      await f.db.c.query('SAVEPOINT routine');
      const changed=ddl.replace(/(AS \$function\$)([\s\S]*)(\$function\$)/,'$1$2\n-- fixture body drift\n$3');
      expect(changed).not.toBe(ddl);await f.db.c.query(changed);
      await expect(assertFunctionBodies(f.db.c,f.db.schema)).rejects.toThrow('FUNCTION_BODY_DRIFT');reached++;
      await f.db.c.query('ROLLBACK TO routine');await assertFunctionBodies(f.db.c,f.db.schema);
    }
    await f.db.c.query('ROLLBACK');
    console.info('FUNCTION_BODY_DRIFT_SIGNATURES',JSON.stringify({reached,restored:reached,semantic_replacement:'separate same-signature enter_cost_v1 test; this all-signature check uses body-comment drift'}));
  }finally{await f.db.c.query('ROLLBACK');await f.close();}
});

test('TCGCSV approval evidence and operator-status projection remain closed under provisioning drift',async()=>{
 const f=await runtimeFixture();try{
  await f.db.c.query(`GRANT SELECT(approval_ref) ON "ProviderApproval" TO "${f.role}"`);
  await expect(provisionGuardOwner(f.db.c,f.db.schema,f.guard)).rejects.toThrow('PROVIDER_APPROVAL_ACL_DRIFT');
  await f.db.c.query(`REVOKE SELECT(approval_ref) ON "ProviderApproval" FROM "${f.role}"`);
  await f.db.c.query(`GRANT UPDATE(enabled) ON "ProviderApproval" TO "${f.role}"`);
  await expect(provisionGuardOwner(f.db.c,f.db.schema,f.guard)).rejects.toThrow('PROVIDER_APPROVAL_ACL_DRIFT');
  await f.db.c.query(`REVOKE UPDATE(enabled) ON "ProviderApproval" FROM "${f.role}"`);
  const migration=await readFile('prisma/migrations/202612020030_tcgcsv_ingestion/migration.sql','utf8');
  const original=migration.match(/CREATE VIEW "TCGCSVSyncStatus"[\s\S]*?;/)?.[0]?.replace('CREATE VIEW','CREATE OR REPLACE VIEW');
  expect(original).toBeDefined();
  const changed=original!.replace('coalesce(a.enabled,false) enabled','false enabled');
  expect(changed).not.toBe(original);
  await f.db.c.query(changed);
  await expect(provisionGuardOwner(f.db.c,f.db.schema,f.guard)).rejects.toThrow('PROVIDER_STATUS_VIEW_DRIFT');
  await f.db.c.query(original!);
  await expect(provisionGuardOwner(f.db.c,f.db.schema,f.guard)).resolves.toBeUndefined();
 } finally {await f.close();}
});
