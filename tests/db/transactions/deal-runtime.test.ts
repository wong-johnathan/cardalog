import { randomUUID } from "node:crypto";
import { expect, test, vi } from "vitest";
vi.mock("server-only",()=>({}));
import { executeGuarded } from "../../../src/server/transactions/kernel";
import type { Tx } from "../../../src/server/transactions/locks";
import { runtimeFixture } from "./runtime-fixture";
import { commitAckProxy } from "./commit-proxy";
import { denyClone,prismaQuery,saveScopeDenials,scopeDenial,type ScopeDenial } from './scope-denial';

async function fixture(connectionString?:string) {
  const f=await runtimeFixture(connectionString?{connectionString}:{});
  // Migrator-only offered stock preparation, with all gates restored before use.
  await f.db.c.query('ALTER TABLE "Listing" DISABLE TRIGGER guard_admit');
  await f.db.c.query('UPDATE "Listing" SET quantity=1 WHERE id=$1',[f.ids.listing]);
  await f.db.c.query('ALTER TABLE "Listing" ENABLE TRIGGER guard_admit');
  // Do not mask pre-implementation red with a registry CHECK failure.
  const installed=(await f.db.c.query("SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname=$1 AND proname='enter_deal_v1'",[f.db.schema])).rowCount;
  if(installed) await f.db.c.query(`INSERT INTO "${f.db.schema}_guard".command VALUES ($1,'DealFixture.v1','DEAL',1)`,[f.role]);
  await f.db.c.query(`GRANT INSERT ON "Reservation","ReservationRevision","ReservationAllocation" TO "${f.role}"`);
  const reservation=randomUUID(), revision=randomUUID(), allocation=randomUUID();
  let reached=0;
  const definition={...f.definition,command:'DealFixture.v1',
    discover:async()=>({kind:'DEAL' as const,seller:f.ids.seller,buyer:f.ids.buyer,variant:f.ids.variant,listing_ids:[f.ids.listing],reservation_ids:[reservation],lot_ids:[f.ids.lot],new_revision_id:revision}),
    mutate:async(tx:Tx,receipt:string)=>{
      reached++;
      await tx.$executeRawUnsafe(`UPDATE "Listing" SET quantity=quantity-1,version=version+1 WHERE id=$1::uuid`,f.ids.listing);
      await tx.$executeRawUnsafe(`INSERT INTO "Reservation"(id,listing_id,buyer_id,seller_id,variant_id,condition,quantity,agreed_unit_price_cents,status,sold_at,due_at,original_revision_id,current_revision_id,created_receipt_id) VALUES ($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,'NM',1,150,'PENDING',now(),now()+interval '720 hours',$6::uuid,$6::uuid,$7::uuid)`,reservation,f.ids.listing,f.ids.buyer,f.ids.seller,f.ids.variant,revision,receipt);
      await tx.$executeRawUnsafe(`INSERT INTO "ReservationRevision"(id,reservation_id,revision_no,quantity,agreed_unit_price_cents,effective_cost_total_cents,recorded_quantity,defaulted_quantity,actor_id,cause) VALUES ($1::uuid,$2::uuid,1,1,150,100,1,0,$3::uuid,'RESERVE')`,revision,reservation,f.ids.seller);
      await tx.$executeRawUnsafe(`INSERT INTO "ReservationAllocation" SELECT $1::uuid,$2::uuid,$3::uuid,id,user_id,variant_id,condition,1,1,unit_cost_cents,cost_provenance,coalesce(unit_cost_cents,0),unit_cost_cents IS NULL,cost_version,version FROM "Lot" WHERE id=$4::uuid`,allocation,reservation,revision,f.ids.lot);
      await tx.$executeRawUnsafe(`UPDATE "StockVersion" SET version=version+1 WHERE user_id=$1::uuid AND variant_id=$2::uuid`,f.ids.seller,f.ids.variant);
      await tx.$executeRawUnsafe(`INSERT INTO "Outbox" VALUES ($1::uuid,'Reserved','{}','Reservation',$2::uuid,0,'PENDING',0)`,receipt,reservation);
      return {resource_kind:'Reservation',resource_id:reservation,result_version:0,outcome:'ACCEPTED'};
    },project:async()=>({reservation})};
  return {...f,reservation,revision,definition,reached:()=>reached};
}

async function enter(f:Awaited<ReturnType<typeof fixture>>, id:string) {
  return f.a.query('SELECT enter_deal_v1($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) principal',
    ['DealFixture.v1',f.ids.seller,f.session,f.ids.listing,f.ids.buyer,f.ids.seller,f.ids.variant,f.reservation,f.revision,'manual','f'.repeat(64),id]);
}

test('DEAL all seven declared operations deny undeclared identity and parent rows before canonical cyclic seal',async()=>{
  const f=await fixture(),evidence:ScopeDenial[]=[];
  try {
    const d={...f.definition,project:async(tx:Tx,accepted:{resource_id:string})=>{
      const q=prismaQuery(tx);
      for(const [table,where,args,changes] of [
        ['Reservation','id=$1::uuid',[f.reservation],{id:randomUUID()}],
        ['ReservationRevision','id=$1::uuid',[f.revision],{reservation_id:f.ids.reservation}],
        ['ReservationAllocation','reservation_id=$1::uuid',[f.reservation],{revision_id:f.ids.revision}],
        ['Outbox','id=(SELECT created_receipt_id FROM "Reservation" WHERE id=$1::uuid)',[f.reservation],{effect_id:f.ids.reservation}],
        ['MutationReceipt','resource_id=$1::uuid',[accepted.resource_id],{id:randomUUID()}],
      ] as [string,string,unknown[],Record<string,unknown>][])evidence.push(await denyClone(q,'DEAL',table,where,args,changes,'deal scope denied'));
      for(const [table,sql,args] of [
        ['Listing','UPDATE "Listing" SET seller_id=$1::uuid WHERE id=$2::uuid',[f.ids.buyer,f.ids.listing]],
        ['StockVersion','UPDATE "StockVersion" SET user_id=$1::uuid WHERE user_id=$2::uuid AND variant_id=$3::uuid',[f.ids.buyer,f.ids.seller,f.ids.variant]],
      ] as [string,string,unknown[]][])evidence.push(await scopeDenial(q,'DEAL',table,'UPDATE','real OLD / NEW existing User',sql,args,'deal scope denied'));
      return {reservation:f.reservation};
    }};
    await executeGuarded(f.runtime,d,'deal-scope',{value:1});expect(f.reached()).toBe(1);expect(evidence).toHaveLength(7);
    expect((await f.a.query('SELECT status FROM "Reservation" WHERE id=$1',[f.reservation])).rows).toEqual([{status:'PENDING'}]);
    await saveScopeDenials(f.db.schema,evidence);
  }finally{await f.close();}
});

test('DEAL omitted seal and early lifecycle flush cannot commit; entry savepoint rollback releases both users and authority',async()=>{
  const f=await fixture(); try {
    await f.a.query('BEGIN'); await f.a.query('SAVEPOINT before_entry'); await enter(f,randomUUID());
    await f.a.query('ROLLBACK TO before_entry');
    await f.db.c.query('BEGIN'); await expect(f.db.c.query('SELECT id FROM "User" WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE NOWAIT',[[f.ids.seller,f.ids.buyer]])).resolves.toBeDefined(); await f.db.c.query('ROLLBACK');
    await expect(f.a.query('SELECT prepare_write_v1()')).rejects.toMatchObject({code:'42501'}); await f.a.query('ROLLBACK');
    await f.a.query('BEGIN'); await enter(f,randomUUID()); await f.a.query('SELECT prepare_write_v1()');
    await expect(f.a.query('COMMIT')).rejects.toMatchObject({code:'42501'});
    await f.a.query('BEGIN'); await enter(f,randomUUID());
    await expect(f.a.query('SET CONSTRAINTS ALL IMMEDIATE')).rejects.toMatchObject({code:'42501'}); await f.a.query('ROLLBACK');
    expect((await f.a.query('SELECT quantity FROM "Listing" WHERE id=$1',[f.ids.listing])).rows[0].quantity).toBe(1);
  } finally {await f.close();}
});

test('DEAL canonical FIFO rejects a compatible but later unpinned lot at seal',async()=>{
  const f=await fixture(); try {
    const later=randomUUID();
    await f.db.c.query('ALTER TABLE "Lot" DISABLE TRIGGER guard_admit');
    await f.db.c.query('INSERT INTO "Lot"(id,user_id,variant_id,condition,quantity,unit_cost_cents,cost_provenance,acquired_at,fifo_tie_id) VALUES ($1,$2,$3,\'NM\',1,100,\'RECORDED\',now()+interval \'1 day\',$1)',[later,f.ids.seller,f.ids.variant]);
    await f.db.c.query('ALTER TABLE "Lot" ENABLE TRIGGER guard_admit');
    const definition={...f.definition,mutate:async(tx:Tx,id:string)=>{
      const redirect=new Proxy(tx,{get(target,property){
        if(property!=='$executeRawUnsafe') return Reflect.get(target,property);
        return (sql:string,...args:unknown[])=>target.$executeRawUnsafe(sql,...(sql.startsWith('INSERT INTO "ReservationAllocation"')?args.map(v=>v===f.ids.lot?later:v):args));
      }});
      return f.definition.mutate(redirect,id);
    }};
    await expect(executeGuarded(f.runtime,definition,'fifo',{value:1})).rejects.toThrow('deal truth mismatch');
    expect(f.reached()).toBe(1);
  } finally {await f.close();}
});

test('fixed DEAL commits nonnull cyclic evidence under actual runtime and recovers without a second mutation',async()=>{
  const f=await fixture(); try {
    const accepted=await executeGuarded(f.runtime,f.definition,'deal',{value:1});
    expect(f.reached()).toBe(1);
    expect((await f.a.query('SELECT original_revision_id,current_revision_id,status FROM "Reservation" WHERE id=$1',[f.reservation])).rows[0]).toEqual({original_revision_id:f.revision,current_revision_id:f.revision,status:'PENDING'});
    const recovered=await executeGuarded(f.runtime,{...f.definition,validateNew:async()=>{throw new Error('recovery must precede new preview');}},'deal',{value:1});
    expect(recovered.receipt_id).toBe(accepted.receipt_id); expect(f.reached()).toBe(1);
    expect((await f.a.query('SELECT count(*)::int n FROM "Transfer"')).rows[0].n).toBe(0);
  } finally {await f.close();}
});

test.each(['after-listing','after-bundle','bad-pointer','wrong-parent','wrong-cost','wrong-stock-version'] as const)('DEAL %s rolls back reached effects and bootstrap',async(fault)=>{
  const f=await fixture(); try {
    let reached=false;
    const original=f.definition.mutate;
    const definition={...f.definition,mutate:async(tx:Tx,id:string)=>{
      reached=true;
      if(fault==='after-listing') {await tx.$executeRawUnsafe('UPDATE "Listing" SET quantity=0,version=version+1 WHERE id=$1::uuid',f.ids.listing); throw new Error('FAULT');}
      const effect=await original(tx,id);
      if(fault==='after-bundle') throw new Error('FAULT');
      if(fault==='bad-pointer') await tx.$executeRawUnsafe('UPDATE "Reservation" SET current_revision_id=$1::uuid WHERE id=$2::uuid',f.ids.revision,f.reservation);
      if(fault==='wrong-parent') await tx.$executeRawUnsafe('INSERT INTO "ReservationAllocation" SELECT $1::uuid,reservation_id,revision_id,lot_id,seller_id,variant_id,condition,2,1,source_unit_cost_cents,cost_provenance,effective_unit_cost_cents,defaulted,lot_cost_version,lot_version_at_accept FROM "ReservationAllocation" WHERE id=$2::uuid',randomUUID(),f.ids.allocation);
      if(fault==='wrong-cost') await tx.$executeRawUnsafe('INSERT INTO "ReservationRevision"(id,reservation_id,revision_no,quantity,agreed_unit_price_cents,effective_cost_total_cents,recorded_quantity,defaulted_quantity,actor_id,cause) VALUES ($1::uuid,$2::uuid,1,1,150,0,1,0,$3::uuid,\'RESERVE\')',randomUUID(),f.reservation,f.ids.seller);
      if(fault==='wrong-stock-version') await tx.$executeRawUnsafe('UPDATE "StockVersion" SET version=version+1 WHERE user_id=$1::uuid AND variant_id=$2::uuid',f.ids.seller,f.ids.variant);
      return effect;
    }};
    await expect(executeGuarded(f.runtime,definition,'fault',{value:1})).rejects.toThrow(); expect(reached).toBe(true);
    expect((await f.a.query('SELECT count(*)::int n FROM "Reservation" WHERE id=$1',[f.reservation])).rows[0].n).toBe(0);
    expect((await f.a.query('SELECT quantity FROM "Listing" WHERE id=$1',[f.ids.listing])).rows[0].quantity).toBe(1);
    expect((await f.a.query('SELECT count(*)::int n FROM "MutationReceipt" WHERE command=\'DealFixture.v1\'')).rows[0].n).toBe(0);
  } finally {await f.close();}
});

test('cyclic DEAL actual COMMIT ACK loss does not duplicate the admitted reservation bundle',async()=>{
  const proxy=await commitAckProxy(process.env.TEST_DATABASE_URL!);const f=await fixture(proxy.url);
  try {
    const d={...f.definition,mutate:async(tx:Tx,id:string)=>{const effect=await f.definition.mutate(tx,id);proxy.arm(false);return effect;}};
    const first=await executeGuarded(f.runtime,d,'deal-ack',{value:1});expect(proxy.dropped()).toBe(1);
    expect((await executeGuarded(f.runtime,{...d,validateNew:async()=>{throw new Error('stale-preview');}},'deal-ack',{value:1})).receipt_id).toBe(first.receipt_id);
    expect(f.reached()).toBe(1);
    expect((await f.a.query('SELECT count(*)::int n FROM "Reservation" WHERE id=$1',[f.reservation])).rows[0].n).toBe(1);
  }finally{await f.close();await proxy.close();}
});
