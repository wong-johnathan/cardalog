import { randomUUID } from 'node:crypto';
import { expect, test, vi } from 'vitest';
import { DealsService } from '../../../src/server/deals/service';
import { PgDeletionRepository } from '../../../src/server/lifecycle/projection';
import { DeletionService } from '../../../src/server/lifecycle/service';
import { deletionRuntimeFixture } from './deletion-runtime-fixture';
vi.mock('server-only',()=>({}));
type Json=Record<string,unknown>;
const costs=[{cents:null,provenance:'UNKNOWN'},{cents:'0',provenance:'RECORDED_ZERO'},{cents:'100',provenance:'RECORDED'}] as const;
for(const role of ['seller','buyer'] as const) for(const cost of costs) test(`${role} seals exact role-private accepted minimum (${cost.provenance}), before deleting sources`,async()=>{
 const f=await deletionRuntimeFixture({cost,resale:true,social:true,photos:true});
 try {
  expect((await f.pool.query('SELECT current_user=session_user AND NOT rolsuper restricted FROM pg_roles WHERE rolname=current_user')).rows[0].restricted).toBe(true);
  const subject=f.ids[role];let captured:Json|undefined;
  const repo=new PgDeletionRepository(f.pool,{async seal(s,id,version,bytes){
   expect(s).toBe(subject);expect(id).not.toBe(f.ids.reservation);expect(version).toBe(1);
   expect((await f.db.c.query('SELECT count(*)::int n FROM "ReservationAllocation"')).rows[0].n).toBe(1);
   expect((await f.db.c.query('SELECT count(*)::int n FROM "LedgerEntry"')).rows[0].n).toBe(1);
   captured=JSON.parse(Buffer.from(bytes).toString());
   return {encrypted_payload:Buffer.from([1]),key_ref:'NON_SECURITY_TEST_DOUBLE'};
  }});
  await f.pool.query('SELECT request_deletion_v1($1,$2)',[subject,role==='seller'?f.sid:f.bid]);await f.pool.query('SELECT deletion_acquire_v1($1)',[subject]);
  const service=new DeletionService(repo);let d=await service.step(await repo.read(subject));
  d=await service.step(d,1);
  expect(captured).toMatchObject({evidence_version:1,role:role.toUpperCase(),variant_id:f.ids.variant,condition:'NM',quantity:2,outcome:'COMPLETED',agreed_unit_price_cents:'150'});
  expect(Object.keys(captured!).sort()).toEqual(['evidence_version','terminal_effect_id','role','variant_id','condition','quantity','outcome','agreed_unit_price_cents','completed_at','cost_corrections',...(role==='seller'?['accepted_revisions','sale_allocations','ledger','financial_corrections']:['acquisition'])].sort());
  if(role==='seller') {
   expect(captured!.accepted_revisions).toEqual([expect.objectContaining({revision_no:1,quantity:2,effective_cost_total_cents:cost.cents===null?'0':cost.cents==='0'?'0':'200',recorded_quantity:cost.cents===null?0:2,defaulted_quantity:cost.cents===null?2:0,allocations:[{ordinal:1,quantity:2,source_unit_cost_cents:cost.cents,cost_provenance:cost.provenance,effective_unit_cost_cents:cost.cents??'0',defaulted:cost.cents===null,lot_cost_version:0}]})]);
   expect(captured!.ledger).toMatchObject({quantity:2,proceeds_cents:'300',cost_cents:cost.cents===null||cost.cents==='0'?'0':'200'});
   expect(captured!.financial_corrections).toEqual([]);expect(captured!.cost_corrections).toEqual([]);
  } else {
   expect(captured!.acquisition).toMatchObject({accepted_quantity:2,accepted_unit_cost_cents:'150',accepted_cost_provenance:'RECORDED',current_quantity:2,current_unit_cost_cents:'150',current_cost_provenance:'RECORDED',cost_version:0});
   for(const field of ['ledger','accepted_revisions','sale_allocations','financial_corrections']) expect(captured).not.toHaveProperty(field);
  }
  const text=JSON.stringify(captured);
  for(const value of [f.ids.seller,f.ids.buyer,f.ids.lot,f.ids.allocation,f.ids.receipt,f.ids.listing,'deleted secret body','synthetic private label','password_hash','sender_id','reason','created_receipt_id']) expect(text).not.toContain(value);
  expect((await f.db.c.query('SELECT count(*)::int n FROM "ReservationAllocation"')).rows[0].n).toBe(0);
  for(let i=0;i<60&&d.phase!=='RECONCILING';i++) d=await service.step(d,100);
  expect(d.phase).toBe('RECONCILING');
  expect((await f.db.c.query('SELECT count(*)::int n FROM "Lot" WHERE user_id=$1',[subject])).rows[0].n).toBe(0);
  await expect(f.pool.query('SELECT * FROM "DeletionEnvelope"')).rejects.toThrow('permission denied');
 } finally {await f.close();}
});

test.each(['seller','buyer'] as const)('%s evidence separates immutable accepted values from owner corrections and excludes unrelated holdings',async role=>{
 const unrelated=randomUUID();
 const f=await deletionRuntimeFixture({resale:true,prepare:async(db,ids)=>{await db.c.query(`INSERT INTO "Lot"(id,user_id,variant_id,condition,quantity,unit_cost_cents,cost_provenance,acquired_at,fifo_tie_id) VALUES($1,$2,$3,'LP',1,999,'RECORDED',clock_timestamp(),$1)`,[unrelated,ids[role],ids.variant]);}});
 try {
  const owner=f.ids[role],session=role==='seller'?f.sid:f.bid;
  const deals=new DealsService(f.runtime,{user_id:owner,session_id:session},Buffer.alloc(32,1));
  const lot=(await f.db.c.query('SELECT id,version,cost_version FROM "Lot" WHERE user_id=$1 AND condition=\'NM\'',[owner])).rows[0];
  const stock=(await f.db.c.query('SELECT version FROM "StockVersion" WHERE user_id=$1',[owner])).rows[0];
  const input={lot_id:lot.id,expected_stock_version:stock.version,expected_lot_version:lot.version,expected_cost_version:lot.cost_version,cost:{unit_cost:{amount_cents:'77',currency:'USD' as const},cost_provenance:'RECORDED' as const},reason:'SECRET_FREE_TEXT_NOT_RETAINED'};
  const preview=await deals.previewCostCorrection(input);await deals.costCorrection({...input,preview_token:preview.preview_token,idempotency_key:'private-correction'});
  if(role==='seller') {
   const ledger=(await f.db.c.query('SELECT id FROM "LedgerEntry" WHERE user_id=$1',[owner])).rows[0].id;
   await deals.financialCorrection({ledger_entry_id:ledger,reason:'SECRET_FREE_TEXT_NOT_RETAINED',after:{proceeds_cents:'300',cost_cents:'210',gross_cents:'90'},idempotency_key:'private-financial'});
  }
  let captured:Json|undefined;
  const repo=new PgDeletionRepository(f.pool,{async seal(s,id,v,bytes){captured=JSON.parse(Buffer.from(bytes).toString());return {encrypted_payload:Buffer.from([1]),key_ref:'NON_SECURITY_TEST_DOUBLE'};}});
  await f.pool.query('SELECT request_deletion_v1($1,$2)',[owner,session]);await f.pool.query('SELECT deletion_acquire_v1($1)',[owner]);
  const service=new DeletionService(repo);const d=await service.step(await repo.read(owner));await service.step(d,1);
  expect(captured!.cost_corrections).toEqual([expect.objectContaining({before_cents:role==='seller'?'100':'150',after_cents:'77',before_provenance:'RECORDED',after_provenance:'RECORDED',prior_cost_version:0})]);
  if(role==='seller') {
   expect(captured!.ledger).toMatchObject({cost_cents:'200',gross_cents:'100'});
   expect(captured!.financial_corrections).toEqual([expect.objectContaining({before:{proceeds_cents:'300',cost_cents:'200',gross_cents:'100'},after:{proceeds_cents:'300',cost_cents:'210',gross_cents:'90'}})]);
   expect(captured!.accepted_revisions).toEqual([expect.objectContaining({allocations:[expect.objectContaining({source_unit_cost_cents:'100',lot_cost_version:0})]})]);
  } else expect(captured!.acquisition).toMatchObject({accepted_unit_cost_cents:'150',current_unit_cost_cents:'77',cost_version:1});
  expect(JSON.stringify(captured)).not.toContain('SECRET_FREE_TEXT_NOT_RETAINED');
  expect(JSON.stringify(captured)).not.toContain(unrelated);expect(JSON.stringify(captured)).not.toContain('"999"');
 } finally {await f.close();}
});

test('changed minimum digest and envelope failure roll back all source removal and checkpoint',async()=>{
 const f=await deletionRuntimeFixture({resale:true});
 try {
  await f.pool.query('SELECT request_deletion_v1($1,$2)',[f.ids.seller,f.sid]);await f.pool.query('SELECT deletion_acquire_v1($1)',[f.ids.seller]);
  const repo=new PgDeletionRepository(f.pool);const d=await repo.disable(await repo.read(f.ids.seller));
  const facts=(await f.pool.query('SELECT deletion_evidence_v1($1,$2,$3,$4,1) evidence',[d.subject_id,d.run_id,d.fence,d.checkpoint_version])).rows[0].evidence;
  expect(facts[0].plaintext).toHaveProperty('accepted_revisions');
  const env=[{digest:'0'.repeat(64),opaque_evidence_id:randomUUID(),key_ref:'NON_SECURITY_TEST_DOUBLE',ciphertext:'01'}];
  await expect(f.pool.query('SELECT deletion_project_v1($1,$2,$3,$4,1,$5)',[d.subject_id,d.run_id,d.fence,d.checkpoint_version,JSON.stringify(env)])).rejects.toThrow('ENVELOPE_REQUIRED');
  await expect(repo.project(d,1)).rejects.toThrow('DELETION_ENVELOPE_UNAVAILABLE');
  expect(await repo.read(d.subject_id)).toEqual(d);
  expect((await f.db.c.query('SELECT count(*)::int n FROM "ReservationAllocation"')).rows[0].n).toBe(1);
  expect((await f.db.c.query('SELECT count(*)::int n FROM "DeletionEnvelope"')).rows[0].n).toBe(0);
 } finally {await f.close();}
});

test('original UNKNOWN acceptance and subsequent ZERO/RECORDED reconciliation revisions survive as separate minimum facts',async()=>{
 const f=await deletionRuntimeFixture({pending:true,resale:true,cost:costs[0]});
 try {
  const seller=new DealsService(f.runtime,{user_id:f.ids.seller,session_id:f.sid},Buffer.alloc(32,1));
  const buyer=new DealsService(f.runtime,{user_id:f.ids.buyer,session_id:f.bid},Buffer.alloc(32,1));
  for(const cents of ['0','55']) {
   const l=(await f.db.c.query('SELECT version,cost_version FROM "Lot" WHERE id=$1',[f.ids.lot])).rows[0];
   const s=(await f.db.c.query('SELECT version FROM "StockVersion" WHERE user_id=$1',[f.ids.seller])).rows[0];
   const input={lot_id:f.ids.lot,expected_stock_version:s.version,expected_lot_version:l.version,expected_cost_version:l.cost_version,cost:{unit_cost:{amount_cents:cents,currency:'USD' as const},cost_provenance:cents==='0'?'RECORDED_ZERO' as const:'RECORDED' as const},reason:'SECRET_REASON'};
   const preview=await seller.previewCostCorrection(input);await seller.costCorrection({...input,preview_token:preview.preview_token,idempotency_key:'correct-'+cents});
  }
  const r=(await f.db.c.query('SELECT version FROM "Reservation" WHERE id=$1',[f.ids.reservation])).rows[0];
  await buyer.confirm({reservation_id:f.ids.reservation,expected_version:r.version,confirmed_quantity:2,confirmed_unit_price_cents:'150',idempotency_key:'complete'});
  let minimum:Json|undefined;
  const repo=new PgDeletionRepository(f.pool,{async seal(s,id,v,bytes){minimum=JSON.parse(Buffer.from(bytes).toString());return {encrypted_payload:Buffer.from([1]),key_ref:'NON_SECURITY_TEST_DOUBLE'};}});
  await f.pool.query('SELECT request_deletion_v1($1,$2)',[f.ids.seller,f.sid]);await f.pool.query('SELECT deletion_acquire_v1($1)',[f.ids.seller]);
  const d=await repo.disable(await repo.read(f.ids.seller));await repo.project(d,1);
  const revisions=minimum!.accepted_revisions as {revision_no:number;effective_cost_total_cents:string;allocations:{source_unit_cost_cents:string|null;cost_provenance:string;defaulted:boolean}[]}[];
  expect(revisions.map(v=>[v.revision_no,v.effective_cost_total_cents,v.allocations[0]!.source_unit_cost_cents,v.allocations[0]!.cost_provenance,v.allocations[0]!.defaulted])).toEqual([[1,'0',null,'UNKNOWN',true],[2,'0','0','RECORDED_ZERO',false],[3,'110','55','RECORDED',false]]);
  expect(minimum!.ledger).toMatchObject({cost_cents:'110',proceeds_cents:'300',gross_cents:'190'});
  expect(minimum!.cost_corrections).toHaveLength(2);expect(JSON.stringify(minimum)).not.toContain('SECRET_REASON');
 }finally{await f.close();}
});

test.each([null,'0'])('buyer current %s basis remains distinct from original accepted acquisition cost',async cents=>{
 const f=await deletionRuntimeFixture({resale:true});
 try {
  const buyer=new DealsService(f.runtime,{user_id:f.ids.buyer,session_id:f.bid},Buffer.alloc(32,1));
  const l=(await f.db.c.query('SELECT id,version,cost_version FROM "Lot" WHERE user_id=$1',[f.ids.buyer])).rows[0];
  const s=(await f.db.c.query('SELECT version FROM "StockVersion" WHERE user_id=$1',[f.ids.buyer])).rows[0];
  const cost=cents===null?{unit_cost:null,cost_provenance:'UNKNOWN' as const}:{unit_cost:{amount_cents:cents,currency:'USD' as const},cost_provenance:'RECORDED_ZERO' as const};
  const input={lot_id:l.id,expected_stock_version:s.version,expected_lot_version:l.version,expected_cost_version:l.cost_version,cost,reason:'PRIVATE_REASON'};
  const preview=await buyer.previewCostCorrection(input);await buyer.costCorrection({...input,preview_token:preview.preview_token,idempotency_key:'correct'});
  let minimum:Json|undefined;
  const repo=new PgDeletionRepository(f.pool,{async seal(s,id,v,bytes){minimum=JSON.parse(Buffer.from(bytes).toString());return {encrypted_payload:Buffer.from([1]),key_ref:'NON_SECURITY_TEST_DOUBLE'};}});
  await f.pool.query('SELECT request_deletion_v1($1,$2)',[f.ids.buyer,f.bid]);await f.pool.query('SELECT deletion_acquire_v1($1)',[f.ids.buyer]);
  const d=await repo.disable(await repo.read(f.ids.buyer));await repo.project(d,1);
  expect(minimum!.acquisition).toMatchObject({accepted_unit_cost_cents:'150',accepted_cost_provenance:'RECORDED',current_unit_cost_cents:cents,current_cost_provenance:cost.cost_provenance,cost_version:1});
  expect(minimum!.cost_corrections).toEqual([expect.objectContaining({before_cents:'150',after_cents:cents,after_provenance:cost.cost_provenance})]);
  expect(minimum).not.toHaveProperty('ledger');expect(minimum).not.toHaveProperty('accepted_revisions');expect(JSON.stringify(minimum)).not.toContain('PRIVATE_REASON');
 }finally{await f.close();}
});
