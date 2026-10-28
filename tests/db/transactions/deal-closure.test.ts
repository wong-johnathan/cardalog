import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { expect, test, vi } from 'vitest';
vi.mock('server-only',()=>({}));
import { executeGuarded } from '../../../src/server/transactions/kernel';
import type { Tx } from '../../../src/server/transactions/locks';
import { runtimeFixture } from './runtime-fixture';

// Multiple allocations are intentional: the first lot has 3 free of 5 units,
// and its older 2-unit reservation must remain byte-for-byte unchanged.
async function fixture() {
  const f=await runtimeFixture();
  const lot=randomUUID(), reservation=randomUUID(), revision=randomUUID();
  const allocations=[randomUUID(),randomUUID()];
  await f.db.c.query('BEGIN');
  await f.db.c.query('ALTER TABLE "Listing" DISABLE TRIGGER guard_admit');
  await f.db.c.query('ALTER TABLE "Lot" DISABLE TRIGGER guard_admit');
  await f.db.c.query('UPDATE "Listing" SET quantity=4 WHERE id=$1',[f.ids.listing]);
  await f.db.c.query(`INSERT INTO "Lot"(id,user_id,variant_id,condition,quantity,unit_cost_cents,cost_provenance,acquired_at,fifo_tie_id) VALUES ($1,$2,$3,'NM',1,100,'RECORDED',now()+interval '1 day',$1)`,[lot,f.ids.seller,f.ids.variant]);
  await f.db.c.query('SET CONSTRAINTS ALL IMMEDIATE');
  await f.db.c.query('ALTER TABLE "Listing" ENABLE TRIGGER guard_admit');
  await f.db.c.query('ALTER TABLE "Lot" ENABLE TRIGGER guard_admit');
  await f.db.c.query(`INSERT INTO "${f.db.schema}_guard".command VALUES ($1,'DealClosure.v1','DEAL',1)`,[f.role]);
  await f.db.c.query(`GRANT INSERT ON "Reservation","ReservationRevision","ReservationAllocation" TO "${f.role}"`);
  await f.db.c.query('COMMIT');
  const rows:{table:string;operation:string;count:number}[]=[];
  const definition={...f.definition,command:'DealClosure.v1',
    discover:async()=>({kind:'DEAL' as const,seller:f.ids.seller,buyer:f.ids.buyer,variant:f.ids.variant,listing_ids:[f.ids.listing],reservation_ids:[reservation],lot_ids:[f.ids.lot,lot],new_revision_id:revision}),
    mutate:async(tx:Tx,receipt:string)=>{
      const run=async(table:string,operation:string,sql:string,...args:unknown[])=>{const count=await tx.$executeRawUnsafe(sql,...args);expect(count).toBe(1);rows.push({table,operation,count});};
      await run('Listing','UPDATE','UPDATE "Listing" SET quantity=0,version=version+1 WHERE id=$1::uuid',f.ids.listing);
      await run('Reservation','INSERT',`INSERT INTO "Reservation"(id,listing_id,buyer_id,seller_id,variant_id,condition,quantity,agreed_unit_price_cents,status,sold_at,due_at,original_revision_id,current_revision_id,created_receipt_id) VALUES ($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,'NM',4,150,'PENDING',now(),now()+interval '720 hours',$6::uuid,$6::uuid,$7::uuid)`,reservation,f.ids.listing,f.ids.buyer,f.ids.seller,f.ids.variant,revision,receipt);
      await run('ReservationRevision','INSERT',`INSERT INTO "ReservationRevision"(id,reservation_id,revision_no,quantity,agreed_unit_price_cents,effective_cost_total_cents,recorded_quantity,defaulted_quantity,actor_id,cause) VALUES ($1::uuid,$2::uuid,1,4,150,400,4,0,$3::uuid,'RESERVE')`,revision,reservation,f.ids.seller);
      for(let n=0;n<2;n++) await run('ReservationAllocation','INSERT',`INSERT INTO "ReservationAllocation" SELECT $1::uuid,$2::uuid,$3::uuid,id,user_id,variant_id,condition,$5::int,$6::int,unit_cost_cents,cost_provenance,coalesce(unit_cost_cents,0),unit_cost_cents IS NULL,cost_version,version FROM "Lot" WHERE id=$4::uuid`,allocations[n],reservation,revision,n===0?f.ids.lot:lot,n+1,n===0?3:1);
      await run('StockVersion','UPDATE','UPDATE "StockVersion" SET version=version+1 WHERE user_id=$1::uuid AND variant_id=$2::uuid',f.ids.seller,f.ids.variant);
      await run('Outbox','INSERT',`INSERT INTO "Outbox" VALUES ($1::uuid,'Reserved','{}','Reservation',$2::uuid,0,'PENDING',0)`,receipt,reservation);
      return {resource_kind:'Reservation',resource_id:reservation,result_version:0,outcome:'ACCEPTED'};
    },project:async()=>({reservation})};
  return {...f,lot,reservation,revision,allocations,definition,rows};
}

async function snapshot(f:Awaited<ReturnType<typeof fixture>>) {
  const data:Record<string,unknown>={};
  for(const table of ['Reservation','ReservationRevision','ReservationAllocation','MutationPrincipal','MutationReceipt','Outbox','StockVersion','Listing','Lot','Transfer','SaleAllocation','LedgerEntry']) {
    data[table]=(await f.a.query(`SELECT coalesce(jsonb_agg(j ORDER BY j::text),'[]'::jsonb) rows FROM (SELECT to_jsonb(t) j FROM "${table}" t) s`)).rows[0].rows;
  }
  return data;
}

const stages=['Reservation','ReservationRevision','Allocation1','Allocation2','StockVersion','Outbox','MutationReceipt','seal'] as const;
test.each(stages)('DEAL closure rollback after reached %s restores entire prestate',async(stage)=>{
  const f=await fixture();let reached=0,allocation=0;
  try {
    const before=await snapshot(f);
    const runtime=new Proxy(f.runtime,{get(target,property){
      if(property!=='$transaction')return Reflect.get(target,property);
      return (body:(tx:Tx)=>Promise<unknown>,options:unknown)=>target.$transaction(async tx=>body(new Proxy(tx,{get(t,p){
        if(p!=='$executeRawUnsafe'&&p!=='$queryRawUnsafe')return Reflect.get(t,p);
        return async(sql:string,...args:unknown[])=>{
          const result=await (p==='$executeRawUnsafe'?t.$executeRawUnsafe(sql,...args):t.$queryRawUnsafe(sql,...args));
          const matched=stage==='seal'?sql.startsWith('SELECT seal_write_v1'):stage.startsWith('Allocation')?sql.startsWith('INSERT INTO "ReservationAllocation"')&&++allocation===(stage==='Allocation1'?1:2):sql.startsWith(`${stage==='StockVersion'?'UPDATE':'INSERT INTO'} "${stage}"`);
          if(matched){reached++;throw new Error(`REACHED_${stage}`);}return result;
        };
      }})),options as Parameters<typeof target.$transaction>[1]);
    }});
    await expect(executeGuarded(runtime,f.definition,'fault',{value:1})).rejects.toThrow(`REACHED_${stage}`);
    expect(reached).toBe(1);expect(await snapshot(f)).toEqual(before);
    console.info('DEAL_CLOSURE_FAULT',JSON.stringify({stage,reached,prestate_restored:true}));
  } finally {await f.close();}
});

test('DEAL closure commits two allocations, exact pointers, full receipt/outbox and zero pending financial effects',async()=>{
  const f=await fixture();try {
    const original=(await f.a.query('SELECT to_jsonb(r) row FROM "Reservation" r WHERE id=$1',[f.ids.reservation])).rows[0].row;
    const result=await executeGuarded(f.runtime,f.definition,'positive',{value:1});
    expect((await f.a.query('SELECT original_revision_id,current_revision_id FROM "Reservation" WHERE id=$1',[f.reservation])).rows).toEqual([{original_revision_id:f.revision,current_revision_id:f.revision}]);
    expect((await f.a.query('SELECT quantity,ordinal FROM "ReservationAllocation" WHERE revision_id=$1 ORDER BY ordinal',[f.revision])).rows).toEqual([{quantity:3,ordinal:1},{quantity:1,ordinal:2}]);
    expect((await f.a.query('SELECT to_jsonb(r) row FROM "Reservation" r WHERE id=$1',[f.ids.reservation])).rows[0].row).toEqual(original);
    for(const table of ['MutationReceipt','Outbox'])expect((await f.a.query(`SELECT count(*)::int n FROM "${table}" WHERE id=$1`,[result.receipt_id])).rows[0].n).toBe(1);
    for(const table of ['Transfer','SaleAllocation','LedgerEntry'])expect((await f.a.query(`SELECT count(*)::int n FROM "${table}"`)).rows[0].n).toBe(0);
    await mkdir('.verification',{recursive:true});await writeFile('.verification/deal-executed-closure.json',JSON.stringify({case:'DEAL closure commits two allocations, exact pointers, full receipt/outbox and zero pending financial effects',recipe:'DEAL',role:'restricted LOGIN',sealed:true,rows:f.rows,receipt_count:1,outbox_count:1},null,2)+'\n');
  }finally{await f.close();}
});
