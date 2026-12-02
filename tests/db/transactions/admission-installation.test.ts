import { expect, it, vi } from "vitest";
import { mkdir, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import bodyContract from "../../../prisma/function-body-contract.json";
vi.mock("server-only", () => ({}));
import { provisionGuardOwner } from "../../../prisma/provision-guard-owner";
import { runtimeFixture } from "./runtime-fixture";

it("guard owner, future EXECUTE defaults, private function and column drift are checked, not silently broadened",async()=>{
  const f=await runtimeFixture();
  try {
    const functions=(await f.db.c.query(`SELECT n.nspname schema,p.proname name,pg_get_function_identity_arguments(p.oid) args,
      p.provolatile volatility,p.prosecdef definer,r.rolname owner,p.proconfig config,
      has_function_privilege($3,p.oid,'EXECUTE') runtime_execute
      FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace JOIN pg_roles r ON r.oid=p.proowner
      WHERE n.nspname IN ($1,$2) ORDER BY 1,2`,[f.db.schema,`${f.db.schema}_guard`,f.role])).rows;
    const triggers=(await f.db.c.query(`SELECT c.relname relation,t.tgname name,t.tgtype kind,t.tgenabled enabled,t.tgdeferrable deferrable,p.proname function
      FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace JOIN pg_proc p ON p.oid=t.tgfoid
      WHERE n.nspname IN ($1,$2) AND NOT t.tgisinternal ORDER BY 1,2`,[f.db.schema,`${f.db.schema}_guard`])).rows;
    const permissions=(await f.db.c.query(`SELECT * FROM "${f.db.schema}_guard".permission ORDER BY 1,2,3`)).rows;
    const columns=(await f.db.c.query(`SELECT c.relname relation,a.attname column,
      has_column_privilege($2,c.oid,a.attnum,'SELECT') runtime_select,
      has_column_privilege($2,c.oid,a.attnum,'INSERT') runtime_insert,
      has_column_privilege($2,c.oid,a.attnum,'UPDATE') runtime_update,
      has_column_privilege($3,c.oid,a.attnum,'SELECT') guard_select,
      has_column_privilege($3,c.oid,a.attnum,'INSERT') guard_insert,
      has_column_privilege($3,c.oid,a.attnum,'UPDATE') guard_update
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace JOIN pg_attribute a ON a.attrelid=c.oid
      WHERE n.nspname=$1 AND c.relkind IN ('r','v') AND a.attnum>0 AND NOT a.attisdropped ORDER BY 1,2`,[f.db.schema,f.role,f.guard])).rows;
    expect(functions.filter((r)=>r.runtime_execute).map((r)=>r.name).sort()).toEqual(["claim_job_v1","claim_subject_v1","enter_adjust_v1","enter_auth_v1","enter_cancel_v1","enter_cleanup_v1","enter_complete_v1","enter_cost_v1","enter_deal_v1","enter_financial_v1","enter_inventory_v1","enter_message_v1","enter_moderation_v1","enter_registration_v1","enter_report_v1","enter_subject_effect_v1","enter_subject_init_v1","enter_trust_v1","enter_user_v1","enter_worker_v1","finish_cleanup_handover_v1","finish_recovery_v1","finish_subject_recovery_v1","ingest_page_v1","ingest_tcgcsv_page_v1","plan_adjust_v1","plan_inventory_v1","prepare_registration_v1","prepare_subject_v1","prepare_user_v1","prepare_write_v1","record_ingestion_failure_v1","record_job_failure_v1","renew_job_v1","renew_subject_v1","require_read_committed_v1","seal_ingestion_v1","seal_registration_v1","seal_subject_v1","seal_user_v1","seal_write_v1","takeover_job_v1","takeover_subject_v1","valid_cost"]);
    expect(functions.find(r=>r.name==="ingest_tcgcsv_page_v1")).toMatchObject({
      schema:f.db.schema, args:"jid uuid, run uuid, f bigint, page jsonb", volatility:"v",
      definer:true, owner:f.guard, config:["search_path=pg_catalog"], runtime_execute:true,
    });
    await mkdir(".verification",{recursive:true});
    const inventoryBodies=(await f.db.c.query<{name:string;args:string;body:string}>(`SELECT p.proname name,pg_catalog.oidvectortypes(p.proargtypes) args,p.prosrc body
      FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
      WHERE n.nspname=$1 AND p.proname IN ('enter_inventory_v1','plan_inventory_v1','seal_inventory_v1') ORDER BY p.proname`,[f.db.schema])).rows.map(({name,args,body})=>({
        signature:`app.${name}(${args.replaceAll(' ','')})`,
        body_sha256:createHash('sha256').update(body.replaceAll(`${f.db.schema}_guard`,'@guard@').replaceAll(`${f.db.schema}_jobs`,'@jobs@').replaceAll(f.db.schema,'@app@')).digest('hex'),
      }));
    expect(inventoryBodies).toHaveLength(3);
    for(const row of inventoryBodies) expect(row.body_sha256).toBe((bodyContract as Record<string,{body_sha256:string}>)[row.signature]!.body_sha256);
    await writeFile(".verification/inventory-installed-body-hashes.json",JSON.stringify(inventoryBodies,null,2)+"\n");
    await writeFile(".verification/guard-runtime-inventory.json",JSON.stringify({functions,triggers,permissions,columns},null,2)+"\n");
    await provisionGuardOwner(f.db.c,f.db.schema,f.guard);
    await expect(provisionGuardOwner(f.db.c,f.db.schema,f.role)).rejects.toThrow("UNSAFE_GUARD_OWNER");
    const g=`"${f.db.schema}_guard"`;
    await f.db.c.query(`SET ROLE "${f.guard}"`);
    await f.db.c.query(`CREATE FUNCTION ${g}.future_unclassified() RETURNS int LANGUAGE sql AS 'SELECT 1'`);
    await f.db.c.query("RESET ROLE");
    expect((await f.db.c.query(`SELECT has_function_privilege($1,'${g}.future_unclassified()','EXECUTE') p`,[f.role])).rows[0].p).toBe(false);
    await expect(provisionGuardOwner(f.db.c,f.db.schema,f.guard)).rejects.toThrow("GUARD_PRIVATE_FUNCTION_DRIFT");
    await f.db.c.query(`DROP FUNCTION ${g}.future_unclassified()`);
    await f.db.c.query(`ALTER FUNCTION ${g}.admit_v1() SET search_path=public`);
    await expect(provisionGuardOwner(f.db.c,f.db.schema,f.guard)).rejects.toThrow("GUARD_PRIVATE_FUNCTION_DRIFT");
    await f.db.c.query(`ALTER FUNCTION ${g}.admit_v1() SET search_path=pg_catalog`);
    await f.db.c.query(`GRANT EXECUTE ON FUNCTION seal_domain_v1(uuid) TO "${f.role}"`);
    await expect(provisionGuardOwner(f.db.c,f.db.schema,f.guard)).rejects.toThrow("GUARD_FUNCTION_DRIFT");
    await f.db.c.query(`REVOKE EXECUTE ON FUNCTION seal_domain_v1(uuid) FROM "${f.role}"`);
    await f.db.c.query(`GRANT SELECT(encrypted_payload) ON "RetainedEvidence" TO "${f.guard}"`);
    await expect(provisionGuardOwner(f.db.c,f.db.schema,f.guard)).rejects.toThrow("GUARD_COLUMN_DRIFT");
  }finally{await f.db.c.query("RESET ROLE");await f.close();}
});
