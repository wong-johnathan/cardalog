import { randomUUID } from 'node:crypto';
import { expect, test, vi } from 'vitest';
import { DealsService } from '../../../src/server/deals/service';
import { PgDeletionRepository } from '../../../src/server/lifecycle/projection';
import { deletionRuntimeFixture } from './deletion-runtime-fixture';
vi.mock('server-only',()=>({}));

for(const first of ['seller','buyer'] as const) test(`${first} then survivor: seal available compacted minimum before destructive cleanup, with corrections and fenced retry`,async()=>{
 const f=await deletionRuntimeFixture({resale:true});
 try {
  expect((await f.pool.query('SELECT current_user=session_user AND NOT rolsuper restricted FROM pg_roles WHERE rolname=current_user')).rows[0].restricted).toBe(true);
  const second=first==='seller'?'buyer':'seller';
  const synthetic={async seal(){return {encrypted_payload:Buffer.from([1]),key_ref:'NON_SECURITY_TEST_DOUBLE'};}};
  const firstRepo=new PgDeletionRepository(f.pool,synthetic);
  await f.pool.query('SELECT request_deletion_v1($1,$2)',[f.ids[first],first==='seller'?f.sid:f.bid]);
  await f.pool.query('SELECT deletion_acquire_v1($1)',[f.ids[first]]);
  let prior=await firstRepo.disable(await firstRepo.read(f.ids[first]));
  for(let i=0;i<60&&prior.phase!=='RECONCILING';i++) prior=await firstRepo.project(prior,1);
  expect(prior.phase).toBe('RECONCILING');
  expect((await f.db.c.query('SELECT count(*)::int n FROM "Reservation"')).rows[0].n).toBe(0);
  const owner=f.ids[second],session=second==='seller'?f.sid:f.bid;
  const deals=new DealsService(f.runtime,{user_id:owner,session_id:session},Buffer.alloc(32,1));
  if(second==='buyer') {
   const l=(await f.db.c.query('SELECT id,version,cost_version FROM "Lot" WHERE user_id=$1',[owner])).rows[0];
   const s=(await f.db.c.query('SELECT version FROM "StockVersion" WHERE user_id=$1',[owner])).rows[0];
   const input={lot_id:l.id,expected_stock_version:s.version,expected_lot_version:l.version,expected_cost_version:l.cost_version,cost:{unit_cost:{amount_cents:'77',currency:'USD' as const},cost_provenance:'RECORDED' as const},reason:'PRIVATE_REASON'};
   const preview=await deals.previewCostCorrection(input);await deals.costCorrection({...input,preview_token:preview.preview_token,idempotency_key:'after-compaction'});
  } else {
   const ledger=(await f.db.c.query('SELECT id FROM "LedgerEntry" WHERE user_id=$1',[owner])).rows[0].id;
   await deals.financialCorrection({ledger_entry_id:ledger,reason:'PRIVATE_REASON',after:{proceeds_cents:'300',cost_cents:'210',gross_cents:'90'},idempotency_key:'after-compaction'});
  }
  await f.pool.query('SELECT request_deletion_v1($1,$2)',[owner,session]);await f.pool.query('SELECT deletion_acquire_v1($1)',[owner]);
  const unavailable=new PgDeletionRepository(f.pool);const d=await unavailable.disable(await unavailable.read(owner));
  // Neither direct cleanup nor unavailable encryption can discard compacted truth.
  await expect(f.pool.query('SELECT deletion_cleanup_v1($1,$2,$3,$4,1)',[owner,d.run_id,d.fence,d.checkpoint_version])).rejects.toThrow();
  await expect(unavailable.project(d,1)).rejects.toThrow('DELETION_ENVELOPE_UNAVAILABLE');
  expect(await unavailable.read(owner)).toEqual(d);
  const facts=(await f.pool.query('SELECT deletion_evidence_v1($1,$2,$3,$4,1) evidence',[owner,d.run_id,d.fence,d.checkpoint_version])).rows[0].evidence;
  expect(facts).toHaveLength(1);
  const fact=facts[0].plaintext;
  expect(fact).toMatchObject({evidence_source:'COMPACTED',role:second.toUpperCase(),terminal_effect_id:f.ids.reservation,quantity:2,condition:'NM',agreed_unit_price_cents:'150'});
  if(second==='buyer') {
   expect(fact.acquisition).toMatchObject({accepted_unit_cost_cents:'150',accepted_cost_provenance:'RECORDED',current_unit_cost_cents:'77',current_cost_provenance:'RECORDED',cost_version:1});
   expect(fact.cost_corrections).toEqual([expect.objectContaining({before_cents:'150',after_cents:'77',allocation_ordinals:[]})]);
   expect(fact).not.toHaveProperty('ledger');
  } else {
   expect(fact.ledger).toMatchObject({proceeds_cents:'300',cost_cents:'200',gross_cents:'100'});
   expect(fact.financial_corrections).toEqual([expect.objectContaining({before:{proceeds_cents:'300',cost_cents:'200',gross_cents:'100'},after:{proceeds_cents:'300',cost_cents:'210',gross_cents:'90'}})]);
   expect(fact.accepted_revisions).toEqual([]);expect(fact.sale_allocations).toEqual([]);
  }
  for(const forbidden of [f.ids[first],f.ids.lot,f.ids.listing,'PRIVATE_REASON','password_hash','sender_id']) expect(JSON.stringify(fact)).not.toContain(forbidden);
  const env={digest:'0'.repeat(64),opaque_evidence_id:randomUUID(),key_ref:'NON_SECURITY_TEST_DOUBLE',ciphertext:'01'};
  await expect(f.pool.query('SELECT deletion_project_v1($1,$2,$3,$4,1,$5)',[owner,d.run_id,d.fence,d.checkpoint_version,JSON.stringify([env])])).rejects.toThrow('ENVELOPE_REQUIRED');
  expect(await unavailable.read(owner)).toEqual(d);
  const validEnv={...env,digest:facts[0].digest};
  const c=await f.pool.connect();try {
   await c.query('BEGIN');
   await c.query('SELECT deletion_project_v1($1,$2,$3,$4,1,$5)',[owner,d.run_id,d.fence,d.checkpoint_version,JSON.stringify([validEnv])]);
   await c.query('ROLLBACK');
  }finally{c.release();}
  expect(await unavailable.read(owner)).toEqual(d);
  expect((await f.db.c.query('SELECT count(*)::int n FROM "CounterpartBusiness" WHERE owner_id=$1',[owner])).rows[0].n).toBe(1);
  expect((await f.db.c.query('SELECT count(*)::int n FROM "DeletionEnvelope" WHERE subject_id=$1',[owner])).rows[0].n).toBe(0);
  await expect(f.pool.query('SELECT deletion_project_v1($1,$2,$3,$4,1,$5)',[owner,d.run_id,String(BigInt(d.fence)+1n),d.checkpoint_version,JSON.stringify([validEnv])])).rejects.toThrow('STALE_DELETION_CHECKPOINT');
  let sealed=0;
  const repo=new PgDeletionRepository(f.pool,{async seal(s,id,v,bytes){
   expect(s).toBe(owner);expect(JSON.parse(Buffer.from(bytes).toString())).toEqual(fact);
   expect((await f.db.c.query('SELECT count(*)::int n FROM "CounterpartBusiness" WHERE owner_id=$1',[owner])).rows[0].n).toBe(1);
   sealed++;return synthetic.seal();
  }});
  // Commit then retry the lost acknowledgement checkpoint: no second removal.
  let next=await repo.project(d,1);expect(sealed).toBe(1);
  await expect(repo.project(d,1)).rejects.toThrow('FORBIDDEN');
  expect((await f.db.c.query('SELECT count(*)::int n FROM "DeletionEnvelope" WHERE subject_id=$1',[owner])).rows[0].n).toBe(1);
  expect((await f.db.c.query('SELECT count(*)::int n FROM "CounterpartBusiness" WHERE owner_id=$1',[owner])).rows[0].n).toBe(0);
  for(let i=0;i<60&&next.phase!=='RECONCILING';i++) next=await repo.project(next,1);
  expect(next.phase).toBe('RECONCILING');expect(next.effective_deleted_at).toBeNull();expect(next.purge_at).toBeNull();
  expect((await f.db.c.query('SELECT count(*)::int n FROM "Lot" WHERE user_id=$1',[owner])).rows[0].n).toBe(0);
  expect((await f.db.c.query('SELECT count(*)::int n FROM "LedgerEntry" WHERE user_id=$1',[owner])).rows[0].n).toBe(0);
  await expect(f.pool.query('SELECT * FROM "DeletionEnvelope"')).rejects.toThrow('permission denied');
 }finally{await f.close();}
});

test('mixed original and101 compacted roots share one bounded batch and cannot bypass sealing through cleanup',async()=>{
 const f=await deletionRuntimeFixture({afterCompletion:async(db,ids)=>{
  await db.c.query(`INSERT INTO "CounterpartBusiness"(id,owner_id,role,terminal_effect_id,outcome,variant_id,condition,agreed_quantity,agreed_unit_price_cents,completed_at)
   SELECT gen_random_uuid(),$1,'SELLER',gen_random_uuid(),'CANCELLED',$2,'NM',2,150,clock_timestamp() FROM generate_series(1,101)`,[ids.seller,ids.variant]);
 }});
 try {
  await f.pool.query('SELECT request_deletion_v1($1,$2)',[f.ids.seller,f.sid]);await f.pool.query('SELECT deletion_acquire_v1($1)',[f.ids.seller]);
  let seals=0;
  const repo=new PgDeletionRepository(f.pool,{async seal(){seals++;return {encrypted_payload:Buffer.from([1]),key_ref:'NON_SECURITY_TEST_DOUBLE'};}});
  const d=await repo.disable(await repo.read(f.ids.seller));
  const first=await repo.project(d,100);expect(seals).toBe(100);
  expect((await f.db.c.query('SELECT (SELECT count(*) FROM "Reservation")+(SELECT count(*) FROM "CounterpartBusiness" WHERE owner_id=$1) n',[f.ids.seller])).rows[0].n).toBe('2');
  await expect(f.pool.query('SELECT deletion_cleanup_v1($1,$2,$3,$4,100)',[first.subject_id,first.run_id,first.fence,first.checkpoint_version])).rejects.toThrow('DELETION_TERMINAL_REMAINING');
  expect(await repo.read(d.subject_id)).toEqual(first);
  const fresh=new PgDeletionRepository(f.pool,{async seal(){seals++;return {encrypted_payload:Buffer.from([1]),key_ref:'NON_SECURITY_TEST_DOUBLE'};}});
  await fresh.project(await fresh.read(d.subject_id),100);expect(seals).toBe(102);
  expect((await f.db.c.query('SELECT count(*)::int n FROM "DeletionEnvelope" WHERE subject_id=$1',[d.subject_id])).rows[0].n).toBe(102);
  expect((await f.db.c.query('SELECT count(*)::int n FROM "CounterpartBusiness" WHERE owner_id=$1',[d.subject_id])).rows[0].n).toBe(0);
 }finally{await f.close();}
});
