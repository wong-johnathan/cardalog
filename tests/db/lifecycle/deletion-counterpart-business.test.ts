import { expect, test, vi } from 'vitest';
import { DealsService } from '../../../src/server/deals/service';
import { PgDeletionRepository } from '../../../src/server/lifecycle/projection';
import { DeletionService } from '../../../src/server/lifecycle/service';
import { deletionRuntimeFixture } from './deletion-runtime-fixture';
vi.mock('server-only',()=>({}));
const envelope={async seal(){return {encrypted_payload:Buffer.from([1]),key_ref:'NON_SECURITY_TEST_DOUBLE'};}};
async function project(f:Awaited<ReturnType<typeof deletionRuntimeFixture>>,role:'seller'|'buyer') {
 const subject=f.ids[role];await f.pool.query('SELECT request_deletion_v1($1,$2)',[subject,role==='seller'?f.sid:f.bid]);await f.pool.query('SELECT deletion_acquire_v1($1)',[subject]);
 const repo=new PgDeletionRepository(f.pool,envelope),service=new DeletionService(repo);let d=await repo.read(subject);
 for(let n=0;n<60 && d.phase!=='RECONCILING';n++) d=await service.step(d,1);
 expect(d.phase).toBe('RECONCILING');return d;
}
test('seller deletion after buyer correction and resale preserves current lot, allocation history, future correction and resale',async()=>{
 const f=await deletionRuntimeFixture({resale:true});
 try {
  const buyer=new DealsService(f.runtime,{user_id:f.ids.buyer,session_id:f.bid},Buffer.alloc(32,1));
  const third=new DealsService(f.runtime,{user_id:f.third,session_id:f.thirdSession},Buffer.alloc(32,1));
  const lot=(await f.db.c.query('SELECT id FROM "Lot" WHERE user_id=$1',[f.ids.buyer])).rows[0].id;
  const correct=async(cents:string,key:string)=>{
   const row=(await f.db.c.query('SELECT l.version,l.cost_version,s.version stock_version FROM "Lot" l JOIN "StockVersion" s ON s.user_id=l.user_id AND s.variant_id=l.variant_id WHERE l.id=$1',[lot])).rows[0];
   const input={lot_id:lot,expected_stock_version:row.stock_version,expected_lot_version:row.version,expected_cost_version:row.cost_version,cost:{unit_cost:{amount_cents:cents,currency:'USD' as const},cost_provenance:'RECORDED' as const},reason:'synthetic owner correction'};
   const preview=await buyer.previewCostCorrection(input);await buyer.costCorrection({...input,preview_token:preview.preview_token,idempotency_key:key});
  };
  const sell=async(key:string)=>{
   const listing=(await f.db.c.query('SELECT version FROM "Listing" WHERE id=$1',[f.buyerListing])).rows[0];
   const stock=(await f.db.c.query('SELECT version FROM "StockVersion" WHERE user_id=$1 AND variant_id=$2',[f.ids.buyer,f.ids.variant])).rows[0];
   const preview=await buyer.previewReserve({listing_id:f.buyerListing,buyer_id:f.third,quantity:1,agreed_unit_price_cents:'200',expected_listing_version:listing.version,expected_stock_version:stock.version});
   const reserved=await buyer.reserve({preview_token:preview.preview_token,idempotency_key:'reserve-'+key});
   await third.confirm({reservation_id:reserved.current.reservation_id,expected_version:reserved.current.version,confirmed_quantity:1,confirmed_unit_price_cents:'200',idempotency_key:'confirm-'+key});
  };
  await correct('77','before');await sell('before');
  const before=(await f.db.c.query('SELECT id,user_id,variant_id,condition,quantity,unit_cost_cents::text,cost_provenance,cost_version,acquired_at,fifo_tie_id FROM "Lot" WHERE id=$1',[lot])).rows[0];
  const allocations=(await f.db.c.query('SELECT to_jsonb(s) data FROM "SaleAllocation" s WHERE lot_id=$1',[lot])).rows;
  await project(f,'seller');
  expect((await f.db.c.query('SELECT id,user_id,variant_id,condition,quantity,unit_cost_cents::text,cost_provenance,cost_version,acquired_at,fifo_tie_id FROM "Lot" WHERE id=$1',[lot])).rows[0]).toEqual(before);
  expect((await f.db.c.query('SELECT to_jsonb(s) data FROM "SaleAllocation" s WHERE lot_id=$1',[lot])).rows).toEqual(allocations);
  expect((await f.db.c.query('SELECT original_quantity,agreed_unit_cost_cents::text FROM "CounterpartAcquisition" WHERE lot_id=$1',[lot])).rows).toEqual([{original_quantity:2,agreed_unit_cost_cents:'150'}]);
  await correct('88','after');await sell('after');
  expect((await f.db.c.query('SELECT quantity FROM "Lot" WHERE id=$1',[lot])).rows[0].quantity).toBe(0);
 } finally {await f.close();}
});
test('buyer deletion preserves seller ledger ID and permits subsequent financial correction without old private chain',async()=>{
 const f=await deletionRuntimeFixture({resale:true});
 try {
  const ledger=(await f.db.c.query('SELECT id FROM "LedgerEntry" WHERE user_id=$1',[f.ids.seller])).rows[0].id;
  await project(f,'buyer');
  const seller=new DealsService(f.runtime,{user_id:f.ids.seller,session_id:f.sid},Buffer.alloc(32,1));
  const corrected=await seller.financialCorrection({ledger_entry_id:ledger,reason:'synthetic correction after detachment',after:{proceeds_cents:'300',cost_cents:'210',gross_cents:'90'},idempotency_key:'after-delete'});
  expect(corrected.current.ledger_entry_id).toBe(ledger);
  expect((await seller.statusSellerDetail(f.ids.reservation))).toMatchObject({state:'COMPACTED',ledger_entry_id:ledger});
 } finally {await f.close();}
});
