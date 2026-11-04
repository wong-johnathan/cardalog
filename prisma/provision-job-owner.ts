import type pg from "pg";
import { assertFunctionBodies } from './function-body-contract';
import { deletionPredicate } from './deletion-contract';
const q=(s:string)=>`"${s.replaceAll('"','""')}"`;
export const jobSignatures=["claim_job_v1(text,text,integer)","renew_job_v1(text,text,uuid,bigint,integer)","takeover_job_v1(text,text,integer)","claim_subject_v1(uuid,integer)","renew_subject_v1(uuid,uuid,bigint,integer)","takeover_subject_v1(uuid,integer)","record_job_failure_v1(uuid,uuid,bigint,text)","finish_cleanup_handover_v1(integer)"] as const;
const jobUpdateColumns=["run_id","fence","attempts","lease_until","retries","last_error","cursor","status","quarantine_count","completed_at"] as const;
const subjectColumns=["subject_id","effective_deleted_at","purge_at","phase","cursor","attempts","fence","run_id","lease_until","checkpoint_version","reconciliation_digest","finalization_event_id","failure_status","last_error","next_attempt"] as const;
export const jobColumns=["id","kind","source","run_id","cursor","lease_until","fence","status","retries","attempts","attempted_count","accepted_count","quarantine_count","retried_count","snapshot_version","mapping_version","code_version","last_error","started_at","completed_at"] as const;
// Migrator-only, dedicated NOLOGIN job owner. Only the exact User/Reservation
// columns required to reconcile a disable-cleanup handover may be read/locked.
export async function provisionJobOwner(c:pg.Client,schema:string,owner:string,guard:string) {
  if(c.getTransactionStatus()!=="I") throw new Error("PROVISION_REQUIRES_IDLE_CONNECTION");
  const jobs=`${schema}_jobs`,g=`${schema}_guard`;
  await c.query("BEGIN");
  try {
    const roles=await c.query<{safe:boolean}>(`SELECT NOT (rolcanlogin OR rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls OR EXISTS(SELECT 1 FROM pg_auth_members WHERE member=r.oid OR roleid=r.oid) OR EXISTS(SELECT 1 FROM pg_namespace WHERE nspname NOT IN ($2) AND has_schema_privilege(r.oid,oid,'CREATE'))) safe FROM pg_roles r WHERE rolname=$1`,[owner,jobs]);
    if(roles.rows.length!==1 || !roles.rows[0]!.safe || owner===guard) throw new Error("UNSAFE_JOB_OWNER");
    const functions=await c.query<{signature:string;safe:boolean}>(`SELECT p.proname||'('||oidvectortypes(p.proargtypes)||')' signature,p.provolatile='v' AND p.prosecdef AND p.proconfig=ARRAY['search_path=pg_catalog'] AND NOT EXISTS(SELECT 1 FROM aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) x WHERE grantee=0 AND privilege_type='EXECUTE') safe FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname=$1 OR (n.nspname=$2 AND p.proname=ANY($3::text[]))`,[jobs,schema,jobSignatures.map(s=>s.split("(")[0])]);
    const expected=[...jobSignatures,"admit_v1()","lifecycle_v1()","lease_v1(text,text,text,uuid,bigint,integer)","subject_lease_v1(text,uuid,uuid,bigint,integer)"].sort();
    if(functions.rows.some(r=>!r.safe) || JSON.stringify(functions.rows.map(r=>r.signature.replaceAll(" ","")).sort())!==JSON.stringify(expected)) throw new Error("JOB_FUNCTION_DRIFT");
    // Reject direct ACL drift even without schema USAGE: a later USAGE grant
    // or inherited membership must not expose a private definer helper. Do not
    // silently revoke a committed bad grant inside a transaction that aborts.
    const helperEscape=await c.query(`SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
      CROSS JOIN LATERAL aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
      WHERE n.nspname=$1 AND a.grantee<>p.proowner AND a.privilege_type='EXECUTE'`,[jobs]);
    if(helperEscape.rowCount) throw new Error("JOB_FUNCTION_DRIFT");
    await assertFunctionBodies(c,schema);
    await c.query(`ALTER DEFAULT PRIVILEGES FOR ROLE ${q(owner)} REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC`);
    await c.query(`ALTER SCHEMA ${q(jobs)} OWNER TO ${q(owner)}`);
    await c.query(`GRANT USAGE,CREATE ON SCHEMA ${q(schema)} TO ${q(owner)}`);
    await c.query(`GRANT USAGE ON SCHEMA ${q(g)} TO ${q(owner)}`);
    await c.query(`GRANT EXECUTE ON FUNCTION ${q(schema)}.${deletionPredicate} TO ${q(owner)}`);
    for(const t of ["capability","partition","context","subject_capability"]) await c.query(`ALTER TABLE ${q(jobs)}.${q(t)} OWNER TO ${q(owner)}`);
    for(const fn of ["admit_v1()","lifecycle_v1()","lease_v1(text,text,text,uuid,bigint,integer)","subject_lease_v1(text,uuid,uuid,bigint,integer)"]) await c.query(`ALTER FUNCTION ${q(jobs)}.${fn} OWNER TO ${q(owner)}`);
    for(const fn of jobSignatures) await c.query(`ALTER FUNCTION ${q(schema)}.${fn} OWNER TO ${q(owner)}`);
    await c.query(`REVOKE CREATE ON SCHEMA ${q(schema)} FROM ${q(owner)}`);
    await c.query(`GRANT SELECT (${jobColumns.map(q).join(",")}),INSERT (${jobColumns.map(q).join(",")}),UPDATE(${jobUpdateColumns.map(q).join(",")}) ON ${q(schema)}."WorkerJob" TO ${q(owner)}`);
    await c.query(`GRANT SELECT (${subjectColumns.map(q).join(',')}),UPDATE(run_id,fence,lease_until) ON ${q(schema)}."DeletionRecord" TO ${q(owner)}`);
    await c.query(`GRANT SELECT(xid,backend,login,phase,command,recipe,job_id,job_run,job_fence) ON ${q(g)}.context TO ${q(owner)}`);
    await c.query(`GRANT SELECT(login,command,recipe,revision) ON ${q(g)}.command TO ${q(owner)}`);
    await c.query(`GRANT SELECT(recipe,relation_name,operation) ON ${q(g)}.permission TO ${q(owner)}`);
    await c.query(`GRANT SELECT(xid,relation_name,operation,tuple),DELETE ON ${q(g)}.ticket TO ${q(owner)}`);
    await c.query(`GRANT SELECT(id,disabled_at) ON ${q(schema)}."User" TO ${q(owner)}`);
    await c.query(`GRANT UPDATE(id) ON ${q(schema)}."User" TO ${q(owner)}`);
    await c.query(`GRANT SELECT(id,seller_id,buyer_id,status) ON ${q(schema)}."Reservation" TO ${q(owner)}`);
    await c.query(`GRANT USAGE ON SCHEMA ${q(jobs)} TO ${q(guard)}`);
    await c.query(`GRANT SELECT(xid,backend,login,phase,operation,ticket,admitted),UPDATE(ticket,admitted) ON ${q(jobs)}.context TO ${q(guard)}`);
    await c.query(`GRANT SELECT(login,subject_id),INSERT(login,subject_id) ON ${q(jobs)}.subject_capability TO ${q(guard)}`);
    await c.query(`GRANT SELECT(login,service,kind,source) ON ${q(jobs)}.capability TO ${q(guard)}`);
    await c.query(`GRANT SELECT(kind,source,job_id) ON ${q(jobs)}.partition TO ${q(guard)}`);
    const rights=await c.query<{table_name:string;col:string;reads:boolean;inserts:boolean;updates:boolean;broad:boolean}>(`SELECT t.relname table_name,a.attname col,has_column_privilege($1,t.oid,a.attnum,'SELECT') reads,has_column_privilege($1,t.oid,a.attnum,'INSERT') inserts,has_column_privilege($1,t.oid,a.attnum,'UPDATE') updates,has_table_privilege($1,t.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') broad FROM pg_class t JOIN pg_namespace n ON n.oid=t.relnamespace JOIN pg_attribute a ON a.attrelid=t.oid WHERE n.nspname=$2 AND t.relkind IN ('r','p','v') AND a.attnum>0 AND NOT a.attisdropped`,[owner,schema]);
    const extraReads:Readonly<Record<string,readonly string[]>>={User:['id','disabled_at'],Reservation:['id','seller_id','buyer_id','status']};
    if(rights.rows.some(r=>r.broad || r.reads!==((r.table_name==='WorkerJob' && (jobColumns as readonly string[]).includes(r.col)) || (r.table_name==='DeletionRecord' && (subjectColumns as readonly string[]).includes(r.col)) || (extraReads[r.table_name]?.includes(r.col)??false)) || r.inserts!==(r.table_name==='WorkerJob') || r.updates!==((r.table_name==='WorkerJob' && (jobUpdateColumns as readonly string[]).includes(r.col)) || (r.table_name==='DeletionRecord' && ['run_id','fence','lease_until'].includes(r.col)) || (r.table_name==='User' && r.col==='id')))) throw new Error("JOB_COLUMN_DRIFT");
    await c.query("COMMIT");
  } catch(error) {await c.query("ROLLBACK");throw error;}
}
