// Promoted verbatim core assertions from coordinator current 062d9e8 probe.
// Imports/evidence destinations relocated; unused entry helper removed. Original immutable.
/* eslint-disable @typescript-eslint/no-explicit-any */
import {randomUUID} from 'node:crypto';
import {writeFile} from 'node:fs/promises';
import {expect,it,vi} from 'vitest';
// Same test-only Next.js server marker mock used by the normal worker suite.
vi.mock('server-only',()=>({}));
import {runtimeFixture} from './runtime-fixture';
import {completeDefinition} from './completion-definition';
import {completionFixture} from '../schema/completion-fixture';
import {executeGuarded} from '../../../src/server/transactions/kernel';
import {provisionJobOwner} from '../../../prisma/provision-job-owner';
const R='.verification';
function worker(f:any,c:any){return {...completeDefinition(f),command:'AutoFixture.v1',identity:{kind:'WORKER' as const,service_name:'auto-transfer.v1' as const,job:{id:c.job_id,run_id:c.run_id,fence:c.fence},checkCapability:async()=>{}}};}


it('independent positive COMPLETE with absent buyer stock seals actual pinned consumption and buyer provenance',async()=>{
 const f=await runtimeFixture({absentBuyerStock:true});try {
 const old=(await f.db.c.query('SELECT quantity,source_unit_cost_cents::text,cost_provenance FROM "ReservationAllocation"')).rows;
 const r=await executeGuarded(f.runtime,completeDefinition(f),'independent-positive',{value:0});
 expect(r.current).toEqual({status:'COMPLETED'});
 expect((await f.db.c.query('SELECT quantity FROM "Lot" WHERE id=$1',[f.ids.lot])).rows).toEqual([{quantity:3}]);
 expect((await f.db.c.query('SELECT quantity,unit_cost_cents::text,cost_provenance,source_tx_id FROM "Lot" WHERE source_tx_id IS NOT NULL')).rows).toEqual([{quantity:2,unit_cost_cents:'150',cost_provenance:'RECORDED',source_tx_id:r.receipt_id}]);
 expect((await f.db.c.query('SELECT quantity,source_unit_cost_cents::text,cost_provenance FROM "SaleAllocation"')).rows).toEqual(old);
 expect((await f.db.c.query('SELECT proceeds_cents::text,cost_cents::text,gross_cents::text FROM "LedgerEntry"')).rows).toEqual([{proceeds_cents:'300',cost_cents:'200',gross_cents:'100'}]);
 const inventory=await f.db.c.query(`SELECT n.nspname,p.proname,pg_get_function_identity_arguments(p.oid) args,pg_get_userbyid(p.proowner) owner,p.prosecdef,p.provolatile,p.proconfig,p.proacl::text FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname=ANY($1) ORDER BY 1,2,3`,[[f.db.schema,f.db.schema+'_guard',f.db.schema+'_jobs']]);
 const acl=await f.db.c.query(`SELECT n.nspname,c.relname,c.relacl::text,a.attname,a.attacl::text FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace LEFT JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped WHERE n.nspname=ANY($1) AND c.relkind IN ('r','p','v') ORDER BY 1,2,a.attnum`,[[f.db.schema,f.db.schema+'_guard',f.db.schema+'_jobs']]);
 const defaults=await f.db.c.query('SELECT pg_get_userbyid(defaclrole) owner,defaclnamespace::regnamespace::text schema,defaclobjtype,defaclacl::text FROM pg_default_acl ORDER BY 1,2,3');
 await writeFile(R+'/independent-catalog.json',JSON.stringify({functions:inventory.rows,relations_columns:acl.rows,defaults:defaults.rows},null,2));
 console.log('INDEPENDENT_COMPLETE pinned=2 remaining=3 buyer_cost=150 proceeds=300 cost=200 gross=100');
 }finally{await f.close();}
});

it.each(['consume','buyer'])('independent final-shape adversary cannot omit %s or substitute provenance',async(mode)=>{
 const f=await runtimeFixture();try {
 const base=completeDefinition(f);let reached=false;
 const d={...base,mutate:async(tx:any,id:string)=>{
 await completionFixture({query:async(sql:string,p:any[])=>{if(mode==='consume' && sql.startsWith('UPDATE "Lot" SET quantity')) {reached=true;return 0;}if(mode==='buyer' && sql.startsWith('INSERT INTO "Lot"')) {reached=true;sql=sql.replace('quantity,buyer_cost_cents,CASE','quantity,buyer_cost_cents+1,CASE');}return tx.$executeRawUnsafe(sql,...p);}},f.ids,undefined,id);
 await tx.$executeRawUnsafe('UPDATE "StockVersion" SET version=version+1');
 await tx.$executeRawUnsafe('INSERT INTO "Outbox" VALUES ($1::uuid,\'Completed\',\'{}\',\'Reservation\',$2::uuid,0,\'PENDING\',0)',id,f.ids.reservation);
 return {resource_kind:'Reservation',resource_id:f.ids.reservation,result_version:1,outcome:'COMPLETED'};
 }};
 await expect(executeGuarded(f.runtime,d,'bad-shape-'+mode,{value:0})).rejects.toMatchObject({meta:{driverAdapterError:{cause:{originalCode:'23514'}}}});
 expect(reached).toBe(true);expect((await f.db.c.query('SELECT status FROM "Reservation"')).rows).toEqual([{status:'PENDING'}]);
 expect((await f.db.c.query('SELECT count(*)::int n FROM "Transfer"')).rows[0].n).toBe(0);
 }finally{await f.close();}
});

it('COMPLETE must advance Reservation version, not merely echo a caller-shaped final version',async()=>{
 const f=await runtimeFixture();try {
 const base=completeDefinition(f);let reached=false;
 const d={...base,mutate:async(tx:any,id:string)=>{
 await completionFixture({query:async(sql:string,p:any[])=>{if(sql.includes("SET status='COMPLETED'")){sql=sql.replace('version=1','version=0');reached=true;}return tx.$executeRawUnsafe(sql,...p);}},f.ids,undefined,id);
 await tx.$executeRawUnsafe('UPDATE "StockVersion" SET version=version+1');
 await tx.$executeRawUnsafe('INSERT INTO "Outbox" VALUES ($1::uuid,\'Completed\',\'{}\',\'Reservation\',$2::uuid,0,\'PENDING\',0)',id,f.ids.reservation);
 return {resource_kind:'Reservation',resource_id:f.ids.reservation,result_version:0,outcome:'COMPLETED'};
 }};
 let error:any;try{await executeGuarded(f.runtime,d,'version-not-bumped',{value:0});}catch(e){error=e;}
 console.log('RESERVATION_VERSION_ATTACK',JSON.stringify({reached,rejected:!!error,rows:(await f.db.c.query('SELECT status,version FROM "Reservation"')).rows}));
 expect(reached).toBe(true);expect(error,'terminal version zero was committed').toBeDefined();
 }finally{await f.close();}
});

it('independent worker mapping rejects null/mismatched service, run, fence, job and source despite caller GUCs',async()=>{
 const f=await runtimeFixture();try {
 const c=(await f.a.query('SELECT * FROM claim_job_v1($1,$2,60)',['auto-transfer',f.ids.reservation])).rows[0];
 const args=['AutoFixture.v1','auto-transfer.v1',c.job_id,c.run_id,c.fence,f.ids.reservation,f.ids.seller,f.ids.buyer,f.ids.variant,'mapping-negative','e'.repeat(64),randomUUID()];
 const sql='SELECT enter_worker_v1($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)';
 for(const [index,value] of [[1,null],[1,'deletion.v1'],[2,null],[2,randomUUID()],[3,null],[3,randomUUID()],[4,null],[4,'0'],[5,randomUUID()]] as [number,any][]) {
 await f.a.query('BEGIN');await f.a.query("SET LOCAL cardalog.service='auto-transfer.v1'");await f.a.query("SET LOCAL cardalog.fence='1'");
 const bad=[...args];bad[index]=value;await expect(f.a.query(sql,bad)).rejects.toMatchObject({code:'42501'});await f.a.query('ROLLBACK');
 }
 expect((await executeGuarded(f.runtime,worker(f,c),'worker-mapping-positive',{value:0})).current).toEqual({status:'COMPLETED'});
 console.log('WORKER_MAPPING 9 negative tuples denied; 1 positive runtime worker COMPLETE committed');
 }finally{await f.a.query('ROLLBACK');await f.close();}
});

it('independent recovery finalizer rechecks DB-clock lease after valid entry, and RECOVERED never admits checkpoint',async()=>{
 const f=await runtimeFixture();try {
 const c=(await f.a.query('SELECT * FROM claim_job_v1($1,$2,60)',['auto-transfer',f.ids.reservation])).rows[0];
 const d=worker(f,c),r=await executeGuarded(f.runtime,d,'lease-recovery',{value:0});
 await f.a.query('SELECT * FROM renew_job_v1($1,$2,$3,$4,1)',['auto-transfer',f.ids.reservation,c.run_id,c.fence]);
 await f.a.query('BEGIN');
 await f.a.query('SELECT enter_worker_v1($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)',['AutoFixture.v1','auto-transfer.v1',c.job_id,c.run_id,c.fence,f.ids.reservation,f.ids.seller,f.ids.buyer,f.ids.variant,'lease-recovery',r? (await f.a.query('SELECT payload_hash FROM "MutationReceipt" WHERE id=$1',[r.receipt_id])).rows[0].payload_hash:'',randomUUID()]);
 await f.a.query('SELECT pg_sleep(GREATEST(0,extract(epoch FROM lease_until-clock_timestamp()))+0.02) FROM "WorkerJob" WHERE id=$1',[c.job_id]);
 await expect(f.a.query('SELECT finish_recovery_v1($1)',[r.receipt_id])).rejects.toMatchObject({code:'42501'});await f.a.query('ROLLBACK');
 const next=(await f.a.query('SELECT * FROM takeover_job_v1($1,$2,60)',['auto-transfer',f.ids.reservation])).rows[0];
 expect(next.fence).toBe('2');expect(next.run_id).not.toBe(c.run_id);
 expect((await executeGuarded(f.runtime,worker(f,next),'lease-recovery',{value:0})).receipt_id).toBe(r.receipt_id);
 await expect(executeGuarded(f.runtime,d,'lease-recovery',{value:0})).rejects.toThrow('FORBIDDEN');
 }finally{await f.a.query('ROLLBACK');await f.close();}
});

it('job-only sealed claim cannot prepare or enter COMPLETE/WORKER later in the same transaction',async()=>{
 const f=await runtimeFixture();try {
 await f.a.query('BEGIN');const c=(await f.a.query('SELECT * FROM claim_job_v1($1,$2,60)',['auto-transfer',f.ids.reservation])).rows[0];
 const statements:[string,any[]][]=[['SELECT prepare_write_v1()',[]],['SELECT enter_complete_v1($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',['CompleteFixture.v1',f.ids.seller,f.session,f.ids.reservation,f.ids.seller,f.ids.buyer,f.ids.variant,'mixing','e'.repeat(64),randomUUID()]],['SELECT enter_worker_v1($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)',['AutoFixture.v1','auto-transfer.v1',c.job_id,c.run_id,c.fence,f.ids.reservation,f.ids.seller,f.ids.buyer,f.ids.variant,'mixing','e'.repeat(64),randomUUID()]]];
 for(const [sql,p]of statements){await f.a.query('SAVEPOINT deny');await expect(f.a.query(sql,p)).rejects.toMatchObject({code:'42501'});await f.a.query('ROLLBACK TO deny');}
 await f.a.query('COMMIT');expect((await f.db.c.query('SELECT fence::text FROM "WorkerJob"')).rows).toEqual([{fence:'1'}]);
 }finally{await f.a.query('ROLLBACK');await f.close();}
});

it('job provisioning must reject explicit runtime private-helper EXECUTE drift, not bless expired unfenced renewal',async()=>{
 const f=await runtimeFixture();try {
 const c=(await f.a.query('SELECT * FROM claim_job_v1($1,$2,1)',['auto-transfer',f.ids.reservation])).rows[0];
 await f.a.query('SELECT pg_sleep(GREATEST(0,extract(epoch FROM lease_until-clock_timestamp()))+0.02) FROM "WorkerJob" WHERE id=$1',[c.job_id]);
 await f.db.c.query(`GRANT USAGE ON SCHEMA "${f.db.schema}_jobs" TO "${f.role}"`);
 await f.db.c.query(`GRANT EXECUTE ON FUNCTION "${f.db.schema}_jobs".lease_v1(text,text,text,uuid,bigint,integer) TO "${f.role}"`);
 let rejection:any;try{await provisionJobOwner(f.db.c,f.db.schema,f.jobOwner,f.guard);}catch(e){rejection=e;}
 let bypass:any;try{bypass=(await f.a.query(`SELECT * FROM "${f.db.schema}_jobs".lease_v1(NULL,'auto-transfer',$1,NULL,NULL,60)`,[f.ids.reservation])).rows;}catch(e){bypass={error:String(e)};}
 console.log('JOB_HELPER_DRIFT',JSON.stringify({provision_rejected:!!rejection,bypass}));
 await writeFile(R+'/job-helper-drift.json',JSON.stringify({provision_rejected:!!rejection,bypass},null,2));
 expect(rejection,'provisioner blessed explicit runtime EXECUTE; NULL action renewed expired lease without run/fence').toBeDefined();
 }finally{await f.close();}
});
