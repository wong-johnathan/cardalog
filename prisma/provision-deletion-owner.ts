import type pg from 'pg';
import baseObjects from './protected-objects.json';
import addedObjects from './protected-objects-025.json';
import retirementObjects from './protected-objects-028.json';
import { assertFunctionBodies } from './function-body-contract';
import { deletionEntries, deletionInternals, deletionPredicate } from './deletion-contract';
const q=(s:string)=>`"${s.replaceAll('"','""')}"`;
// Full-row images are compared by exact tickets. The dedicated NOLOGIN owner,
// not a worker/operator LOGIN, gets the necessary column rights. No schema
// ownership, memberships, trigger/DDL authority or blanket ALL TABLES grants.
export const deletionWrites: Readonly<Record<string,readonly string[]>> = {
 User:['UPDATE'], DeletionRecord:['INSERT','UPDATE'],
 Session:['DELETE'], AuthToken:['DELETE'], UserProfile:['DELETE'],ShareSetting:['DELETE'],PreferredGame:['DELETE'],KeepOverride:['DELETE'],VariantPolicy:['DELETE'],
 CounterpartAcquisition:['INSERT','DELETE'],CounterpartBusiness:['INSERT','DELETE'],CounterpartConversation:['INSERT','DELETE'],CounterpartMessage:['INSERT','DELETE'],CounterpartReadWatermark:['INSERT','UPDATE','DELETE'],
 DeletionEnvelope:['INSERT','DELETE'],FinalizationJournalEvent:['INSERT','UPDATE'],RetainedEvidence:['INSERT','DELETE'],PhysicalCleanupQueue:['INSERT','UPDATE'],PhysicalCleanupReplayAudit:['INSERT'],PhysicalCleanupObjectFinishEvidence:['INSERT'],PhysicalCleanupPendingUploadBarrier:['INSERT'],
 RetentionReadAudit:['INSERT'],RetentionInventory:['INSERT','UPDATE'],RetentionInventorySeal:['INSERT','UPDATE','DELETE'],RestoreSuppression:['INSERT','UPDATE'],
 Listing:['DELETE'],ListingPhoto:['DELETE'],Lot:['UPDATE','DELETE'],CostCorrection:['DELETE'],FinancialCorrection:['DELETE'],LedgerEntry:['UPDATE','DELETE'],
 Reservation:['DELETE'],ReservationRevision:['DELETE'],ReservationAllocation:['DELETE'],Transfer:['DELETE'],SaleAllocation:['DELETE'],StockAdjustment:['DELETE'],StockAdjustmentAllocation:['DELETE'],StockVersion:['DELETE'],
 Review:['DELETE'],Reference:['DELETE'],Report:['DELETE'],ModerationAction:['DELETE'],Conversation:['DELETE'],Message:['DELETE'],ReadWatermark:['DELETE'],MutationReceipt:['INSERT','DELETE'],Outbox:['DELETE'],MutationPrincipal:['INSERT','DELETE'],
};
export async function provisionDeletionOwner(c:pg.Client,schema:string,owner:string) {
 if(c.getTransactionStatus()!=='I') throw new Error('PROVISION_REQUIRES_IDLE_CONNECTION');
 const objects:Record<string,{columns:string[]}>= {...baseObjects,...addedObjects,...retirementObjects};
 const g=q(schema+'_guard'),j=q(schema+'_jobs'),a=q(schema),r=q(owner);
 await c.query('BEGIN');
 try {
  const role=await c.query<{safe:boolean}>(`SELECT NOT (rolcanlogin OR rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls OR EXISTS(SELECT 1 FROM pg_auth_members WHERE member=r.oid OR roleid=r.oid) OR EXISTS(SELECT 1 FROM pg_namespace WHERE nspowner=r.oid OR has_schema_privilege(r.oid,oid,'CREATE'))) safe FROM pg_roles r WHERE rolname=$1`,[owner]);
  if(role.rows.length!==1 || !role.rows[0]!.safe) throw new Error('UNSAFE_DELETION_OWNER');
  await assertFunctionBodies(c,schema);
  const signatures=[...deletionEntries,...deletionInternals];
  const funcs=await c.query<{signature:string;safe:boolean}>(`SELECT p.proname||'('||replace(oidvectortypes(p.proargtypes),' ','')||')' signature,p.provolatile='v' AND p.prosecdef AND p.proconfig=ARRAY['search_path=pg_catalog'] AND NOT EXISTS(SELECT 1 FROM aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) x WHERE grantee<>p.proowner AND privilege_type='EXECUTE') safe FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname=$1 AND p.proname=ANY($2::text[])`,[schema,signatures.map(s=>s.split('(')[0])]);
  if(funcs.rows.some(f=>!f.safe) || JSON.stringify(funcs.rows.map(f=>f.signature).sort())!==JSON.stringify(signatures.map(s=>s.replaceAll(' ','')).sort())) throw new Error('DELETION_FUNCTION_DRIFT');
  await c.query(`ALTER DEFAULT PRIVILEGES FOR ROLE ${r} REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC`);
  await c.query(`GRANT USAGE,CREATE ON SCHEMA ${a} TO ${r}`);
  for(const fn of signatures) await c.query(`ALTER FUNCTION ${a}.${fn} OWNER TO ${r}`);
  await c.query(`REVOKE CREATE ON SCHEMA ${a} FROM ${r}`);
  await c.query(`GRANT USAGE ON SCHEMA ${g},${j} TO ${r}`);
  await c.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON ${g}.deletion_context TO ${r}`);
  await c.query(`GRANT SELECT ON ${g}.context,${g}.command,${g}.member_row,${j}.context TO ${r}`);
  await c.query(`GRANT SELECT,INSERT ON ${j}.subject_capability TO ${r}`);
  await c.query(`GRANT EXECUTE ON FUNCTION ${a}.${deletionPredicate} TO ${r}`);
  await c.query(`GRANT EXECUTE ON FUNCTION ${a}.valid_cost(bigint,${a}."CostProvenance") TO ${r}`);
  await c.query(`GRANT EXECUTE ON FUNCTION ${a}.claim_subject_v1(uuid,integer),${a}.takeover_subject_v1(uuid,integer) TO ${r}`);
  for(const [table,ops] of Object.entries(deletionWrites)) {
   const cols=objects[table]!.columns.map(q).join(',');
   await c.query(`GRANT SELECT(${cols}) ON ${a}.${q(table)} TO ${r}`);
   for(const op of ops) await c.query(`GRANT ${op}${op==='DELETE'?'':`(${cols})`} ON ${a}.${q(table)} TO ${r}`);
  }
  // Lock acquisition needs UPDATE privilege, not broad UPDATE of business truth.
  for(const table of ['Listing','ListingPhoto','Reservation','StockVersion','CounterpartConversation']) await c.query(`GRANT UPDATE(${q(table==='StockVersion'?'version':'id')}) ON ${a}.${q(table)} TO ${r}`);
  const acl=await c.query<{rel:string;col:string;read:boolean;insert:boolean;update:boolean;del:boolean;broad:boolean}>(`SELECT cl.relname rel,att.attname col,has_column_privilege($1,cl.oid,att.attnum,'SELECT') read,has_column_privilege($1,cl.oid,att.attnum,'INSERT') insert,has_column_privilege($1,cl.oid,att.attnum,'UPDATE') update,has_table_privilege($1,cl.oid,'DELETE') del,has_table_privilege($1,cl.oid,'SELECT,INSERT,UPDATE,TRUNCATE,REFERENCES,TRIGGER') broad FROM pg_class cl JOIN pg_namespace n ON n.oid=cl.relnamespace JOIN pg_attribute att ON att.attrelid=cl.oid AND att.attnum>0 AND NOT att.attisdropped WHERE n.nspname=$2 AND cl.relkind IN ('r','v')`,[owner,schema]);
  for(const row of acl.rows) {
   const ops=deletionWrites[row.rel]??[];
   const lockColumn=['Listing','ListingPhoto','Reservation','CounterpartConversation'].includes(row.rel)?'id':row.rel==='StockVersion'?'version':null;
   if(row.broad || row.read!==(row.rel in deletionWrites) || row.insert!==ops.includes('INSERT') || row.update!==(ops.includes('UPDATE')||row.col===lockColumn) || row.del!==ops.includes('DELETE')) throw new Error('DELETION_ACL_DRIFT');
  }
  await c.query('COMMIT');
 } catch(error) {await c.query('ROLLBACK');throw error;}
}
