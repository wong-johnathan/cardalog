import type pg from 'pg';
import { provisionValidatorOwners } from '../../prisma/provision-validator-owners';
import { provisionGuardOwner } from '../../prisma/provision-guard-owner';
import { provisionJobOwner } from '../../prisma/provision-job-owner';
import { provisionDeletionOwner } from '../../prisma/provision-deletion-owner';
import { deletionEntries, deletionInternals } from '../../prisma/deletion-contract';
import { demoPartitions } from '../../src/worker/demo';

const q = (s:string) => `"${s.replaceAll('"','""')}"`;
export const roles = { web:'cardalog_poc_web', worker:'cardalog_poc_worker', guard:'cardalog_poc_guard', jobs:'cardalog_poc_jobs', deletion:'cardalog_poc_deletion', domain:'cardalog_poc_domain', catalogue:'cardalog_poc_catalogue', retention:'cardalog_poc_retention' } as const;
export const authCommands = [ ['register.v1','AUTH_REGISTER'],['login.v1','SESSION_LOGIN'],['logout.v1','SESSION_LOGOUT'],['resetrequest.v1','TOKEN_ISSUE'],['resetconfirm.v1','PASSWORD_RESET'],['change.v1','PASSWORD_CHANGE'],['verify.v1','TOKEN_CONSUME'],['preferences.v1','PREFERENCES'] ] as const;
export const socialCommands = [
  ['MessageEnquire.v1','MESSAGE'],['MessageSend.v1','MESSAGE'],['MessageRead.v1','MESSAGE'],
  ['ReviewCreate.v1','TRUST'],['ReferenceCreate.v1','TRUST'],['ReportCreate.v1','REPORT'],
] as const;
export async function provision(c:pg.Client, env:NodeJS.ProcessEnv) {
  const schema='cardalog_poc';
  const partitions=demoPartitions(env.POC_DEMO_CATALOGUE).map(plan=>plan.partition);
  // This is dedicated-instance admin-only tooling, not imported by the web or
  // worker. Existing role passwords are never reset on an init rerun.
  await c.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
  for (const [kind,name] of Object.entries(roles)) {
    const login=kind==='web'||kind==='worker';
    const found=(await c.query('SELECT * FROM pg_roles WHERE rolname=$1',[name])).rows[0];
    if (!found) {
      const password=login ? env[kind==='web'?'POC_WEB_PASSWORD':'POC_WORKER_PASSWORD'] : undefined;
      if(login && !/^[0-9a-f]{64}$/.test(password??'')) throw new Error('GENERATED_RUNTIME_SECRET_REQUIRED');
      await c.query(`CREATE ROLE ${q(name)} ${login?`LOGIN PASSWORD '${password}'`:'NOLOGIN'} NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`);
    } else if(found.rolcanlogin!==login||found.rolsuper||found.rolcreatedb||found.rolcreaterole||found.rolreplication||found.rolbypassrls) throw new Error('UNSAFE_POC_ROLE');
    const memberships=await c.query('SELECT 1 FROM pg_auth_members WHERE member=(SELECT oid FROM pg_roles WHERE rolname=$1) OR roleid=(SELECT oid FROM pg_roles WHERE rolname=$1)',[name]);
    if(memberships.rowCount) throw new Error('UNSAFE_POC_MEMBERSHIP');
  }
  await provisionValidatorOwners(c,schema,{domain:roles.domain,catalogue:roles.catalogue,retention:roles.retention});
  await provisionGuardOwner(c,schema,roles.guard);
  await provisionJobOwner(c,schema,roles.jobs,roles.guard);
  // The existing deletion-owner installer intentionally demands closed EXECUTE
  // even for public entries. On a rerun, first validate and temporarily close
  // ONLY the three photo entries and the survivor-owned read acknowledgement;
  // unexpected grants remain a hard error. No deletion initiation/worker entry.
  const deletionWebEntries=['listing_photo_remove_enqueue_v1(uuid,uuid[])','listing_photo_reconcile_v1(uuid,uuid,uuid,jsonb)','listing_photo_pending_retire_v1(uuid,uuid,bigint,uuid)','detached_ack_v1(uuid,uuid,uuid,uuid,text)'];
  const grants=(await c.query<{name:string;grantee:string}>(`SELECT p.proname name,pg_get_userbyid(a.grantee) grantee FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace CROSS JOIN LATERAL aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a WHERE n.nspname=$1 AND p.proname=ANY($2::text[]) AND a.grantee<>p.proowner AND a.privilege_type='EXECUTE'`,[schema,[...deletionEntries,...deletionInternals].map(s=>s.split('(')[0])])).rows;
  if(grants.some(g=>g.grantee!==roles.web||!deletionWebEntries.some(s=>s.split('(')[0]===g.name))) throw new Error('POC_DELETION_GRANT_DRIFT');
  for(const fn of deletionWebEntries) await c.query(`REVOKE EXECUTE ON FUNCTION cardalog_poc.${fn} FROM ${q(roles.web)}`);
  await provisionDeletionOwner(c,schema,roles.deletion);
  await c.query('BEGIN');
  try {
    const command=async (login:string, name:string,recipe:string) => {
      await c.query('INSERT INTO cardalog_poc_guard.command(login,command,recipe,revision) VALUES($1,$2,$3,1) ON CONFLICT(login,command) DO NOTHING',[login,name,recipe]);
      const actual=(await c.query('SELECT recipe,revision FROM cardalog_poc_guard.command WHERE login=$1 AND command=$2',[login,name])).rows[0];
      if(actual?.recipe!==recipe||actual?.revision!==1) throw new Error('POC_COMMAND_DRIFT');
    };
    for(const [name,recipe] of authCommands) await command(roles.web,name,recipe);
    for(const [name,recipe] of socialCommands) await command(roles.web,name,recipe);
    for(const name of ['InventoryAdd.v1','InventoryKeep.v1','InventoryCommit.v1','InventoryCost.v1']) await command(roles.web,name,'INVENTORY');
    for(const name of ['ListingCreate.v1','ListingEdit.v1','ListingClose.v1','ListingPhotoPresign.v1','ListingPhotoFinalize.v1','ListingPhotosSave.v1','ListingPhotoReconcile.v1','ListingPhotoAbandon.v1']) await command(roles.web,name,'LISTING');
    const web=q(roles.web), worker=q(roles.worker);
    const database=(await c.query('SELECT current_database() name')).rows[0].name as string;
    for(const role of [web,worker]) {
      await c.query(`GRANT USAGE ON SCHEMA cardalog_poc TO ${role}`);
      await c.query(`ALTER ROLE ${role} IN DATABASE ${q(database)} SET search_path TO cardalog_poc`);
    }
    // Explicit supported runtime read set; no retention/ciphertext/private
    // registry access, ALL TABLES, owner memberships or CREATE authority.
    await c.query(`GRANT SELECT ON cardalog_poc."Game",cardalog_poc."Card",cardalog_poc."Printing",cardalog_poc."Variant",cardalog_poc."PricePoint",cardalog_poc."SourceIdentity",cardalog_poc."User",cardalog_poc."Session",cardalog_poc."AuthToken",cardalog_poc."UserProfile",cardalog_poc."ShareSetting",cardalog_poc."PreferredGame",cardalog_poc."VariantPolicy",cardalog_poc."KeepOverride",cardalog_poc."Listing",cardalog_poc."ListingPhoto",cardalog_poc."StockVersion",cardalog_poc."MutationPrincipal",cardalog_poc."MutationReceipt",cardalog_poc."Reservation",cardalog_poc."ReservationRevision",cardalog_poc."ReservationAllocation",cardalog_poc."Lot",cardalog_poc."Review",cardalog_poc."Reference" TO ${web}`);
    await c.query(`GRANT INSERT ON cardalog_poc."Session",cardalog_poc."AuthToken",cardalog_poc."UserProfile",cardalog_poc."ShareSetting",cardalog_poc."PreferredGame",cardalog_poc."MutationReceipt",cardalog_poc."Lot",cardalog_poc."KeepOverride",cardalog_poc."CostCorrection",cardalog_poc."StockAdjustment",cardalog_poc."StockAdjustmentAllocation",cardalog_poc."Outbox",cardalog_poc."Listing",cardalog_poc."ListingPhoto" TO ${web}`);
    await c.query(`GRANT UPDATE ON cardalog_poc."User",cardalog_poc."Session",cardalog_poc."AuthToken",cardalog_poc."PreferredGame",cardalog_poc."ShareSetting",cardalog_poc."Lot",cardalog_poc."KeepOverride",cardalog_poc."StockVersion",cardalog_poc."Listing",cardalog_poc."ListingPhoto" TO ${web}`);
    await c.query(`GRANT DELETE ON cardalog_poc."ListingPhoto" TO ${web}`);
    // Social writes still require the existing closed MESSAGE/TRUST/REPORT
    // recipes, validated session and the scoped row-admission/seal
    // triggers. The runtime gets only the specific read and write columns
    // needed by those service statements, not direct detached/retention DML.
    const socialReads:Readonly<Record<string,readonly string[]>>={
      Conversation:['id','listing_id','buyer_id','seller_id'],
      Message:['id','conversation_id','sender_id','kind','body','created_at'],
      ReadWatermark:['user_id','conversation_id','last_read_message_id'],
      Report:['id','reporter_id','target_kind','target_id','reason','status'],
      ModerationAction:['id','report_id','operator_id','action','effect','reason','created_at'],
      CounterpartConversation:['id','owner_id','owner_role','variant_id'],
      CounterpartMessage:['id','conversation_id','author_kind','kind','body','created_at'],
      CounterpartReadWatermark:['owner_id','conversation_id','last_read_message_id'],
    };
    const socialInserts:Readonly<Record<string,readonly string[]>>={
      Conversation:['id','listing_id','buyer_id','seller_id'],
      Message:['id','conversation_id','sender_id','kind','body'],
      ReadWatermark:['user_id','conversation_id','last_read_message_id'],
      Review:['id','reservation_id','reviewer_id','rating','body'],
      Reference:['id','author_id','subject_id','body'],
      Report:['id','reporter_id','target_kind','target_id','reason','status'],
    };
    for(const [table,columns] of Object.entries(socialReads)) await c.query(`GRANT SELECT (${columns.map(q).join(',')}) ON cardalog_poc.${q(table)} TO ${web}`);
    for(const [table,columns] of Object.entries(socialInserts)) await c.query(`GRANT INSERT (${columns.map(q).join(',')}) ON cardalog_poc.${q(table)} TO ${web}`);
    await c.query(`GRANT UPDATE (last_read_message_id) ON cardalog_poc."ReadWatermark" TO ${web}`);
    const functions=['require_read_committed_v1()','enter_registration_v1(text,uuid,text,text,text,text,uuid,uuid,text,text,uuid)','prepare_registration_v1()','seal_registration_v1(uuid)','enter_user_v1(text,uuid,uuid,uuid,text,text,uuid)','prepare_user_v1()','seal_user_v1(uuid)','enter_inventory_v1(text,uuid,uuid,uuid,uuid,text,text,uuid)','plan_inventory_v1(jsonb)','enter_auth_v1(text,uuid,uuid,uuid,uuid,text,text,uuid)','prepare_write_v1()','seal_write_v1(uuid)','finish_recovery_v1(uuid)',
      'enter_message_v1(text,uuid,uuid,uuid,uuid,text,text,uuid)','enter_trust_v1(text,uuid,uuid,uuid,text,text,uuid)',
      'enter_report_v1(text,uuid,uuid,text,text,uuid)',
      ...deletionWebEntries];
    for(const fn of functions) await c.query(`GRANT EXECUTE ON FUNCTION cardalog_poc.${fn} TO ${web}`);
    await c.query(`GRANT EXECUTE ON FUNCTION cardalog_poc.valid_cost(bigint,cardalog_poc."CostProvenance") TO ${web}`);
    // Opt-in SYNTHETIC catalogue is the only automatically scheduled writer.
    // No real provider success, deletion, external journal or key capabilities.
    // Reconcile only known demo capabilities when an operator deliberately
    // reruns init with writers stopped. Never alter historical checkpoints or
    // grant a provider namespace. Opting out does not delete catalogue data.
    const knownPartitions=demoPartitions('four-games').map(plan=>plan.partition);
    await c.query(`DELETE FROM cardalog_poc_jobs.capability WHERE login=$1 AND service='ingestion.v1' AND kind='ingestion' AND source=ANY($2::text[]) AND NOT(source=ANY($3::text[]))`,[roles.worker,knownPartitions,partitions]);
    if(partitions.length) {
      await command(roles.worker,'IngestPage.v1','INGESTION');
      await command(roles.worker,'IngestFailure.v1','INGESTION');
      for(const partition of partitions) await c.query(`INSERT INTO cardalog_poc_jobs.capability VALUES($1,'ingestion.v1','ingestion',$2) ON CONFLICT DO NOTHING`,[roles.worker,partition]);
    }
    await c.query(`GRANT SELECT ON cardalog_poc."WorkerJob",cardalog_poc."Card",cardalog_poc."Printing",cardalog_poc."Variant",cardalog_poc."SourceIdentity",cardalog_poc."MutationReceipt" TO ${worker}`);
    for(const fn of ['claim_job_v1(text,text,integer)','takeover_job_v1(text,text,integer)','renew_job_v1(text,text,uuid,bigint,integer)','ingest_page_v1(uuid,uuid,bigint,jsonb)','record_ingestion_failure_v1(uuid,uuid,bigint,text,text)']) await c.query(`GRANT EXECUTE ON FUNCTION cardalog_poc.${fn} TO ${worker}`);
    await c.query('COMMIT');
  } catch(e) { await c.query('ROLLBACK');throw e; }
}
