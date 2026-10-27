import { randomUUID } from "node:crypto";
import { expect, test, vi } from "vitest";
vi.mock('server-only',()=>({}));
import { executeGuarded } from "../../../src/server/transactions/kernel";
import type { Tx } from "../../../src/server/transactions/locks";
import { runtimeFixture } from "./runtime-fixture";
import { commitAckProxy } from "./commit-proxy";
import { denyClone,prismaQuery,saveScopeDenials,scopeDenial,type ScopeDenial } from './scope-denial';

async function fixture(direction:'seller'|'buyer',connectionString?:string) {
  const f=await runtimeFixture(connectionString?{connectionString}:{});
  const disabled=f.ids[direction];
  // Only initial disable is migrator preparation (B2/B8 owns its product API).
  await f.db.c.query('ALTER TABLE "User" DISABLE TRIGGER guard_admit');
  await f.db.c.query('UPDATE "User" SET disabled_at=now() WHERE id=$1',[disabled]);
  await f.db.c.query('ALTER TABLE "User" ENABLE TRIGGER guard_admit');
  const installed=(await f.db.c.query("SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname=$1 AND proname='enter_cleanup_v1'",[f.db.schema])).rowCount;
  if(installed) await f.db.c.query(`INSERT INTO "${f.db.schema}_guard".command VALUES ($1,'CleanupFixture.v1','DISABLE_CLEANUP',1)`,[f.role]);
  await f.db.c.query(`INSERT INTO "${f.db.schema}_jobs".subject_capability VALUES ($1,$2)`,[f.role,disabled]);
  let reached=0;
  const definition={...f.definition,command:'CleanupFixture.v1',
    identity:{kind:'WORKER' as const,service_name:'disable-cleanup.v1' as const,checkCapability:async()=>{}},
    discover:async()=>({kind:'DISABLE_CLEANUP' as const,disabled,seller:f.ids.seller,buyer:f.ids.buyer,variant:f.ids.variant,listing_ids:[f.ids.listing],reservation_ids:[f.ids.reservation],lot_ids:[f.ids.lot]}),
    mutate:async(tx:Tx,id:string)=>{
      reached++;
      await tx.$executeRawUnsafe(`UPDATE "Reservation" SET status='CANCELLED',cancellation_reason='DISABLED_PARTY',version=version+1 WHERE id=$1::uuid AND status='PENDING'`,f.ids.reservation);
      await tx.$executeRawUnsafe(`UPDATE "StockVersion" SET version=version+1 WHERE user_id=$1::uuid AND variant_id=$2::uuid`,f.ids.seller,f.ids.variant);
      await tx.$executeRawUnsafe(`INSERT INTO "Outbox" VALUES ($1::uuid,'Cancelled','{}','Reservation',$2::uuid,0,'PENDING',0)`,id,f.ids.reservation);
      return {resource_kind:'Reservation',resource_id:f.ids.reservation,result_version:1,outcome:'CANCELLED'};
    },project:async()=>({cancelled:true})};
  return {...f,disabled,definition,reached:()=>reached};
}

test('DISABLE_CLEANUP four declared operations deny foreign identity and parent without losing canonical cancellation',async()=>{
  const f=await fixture('buyer'),evidence:ScopeDenial[]=[];
  try {
    const d={...f.definition,project:async(tx:Tx)=>{
      const q=prismaQuery(tx);
      evidence.push(await denyClone(q,'DISABLE_CLEANUP','MutationReceipt',"command='CleanupFixture.v1'",[],{id:randomUUID()},'cleanup scope denied'));
      evidence.push(await denyClone(q,'DISABLE_CLEANUP','Outbox',"event_type='Cancelled'",[],{effect_id:f.ids.listing},'cleanup scope denied'));
      evidence.push(await scopeDenial(q,'DISABLE_CLEANUP','Reservation','UPDATE','real OLD / NEW existing buyer','UPDATE "Reservation" SET buyer_id=$1::uuid WHERE id=$2::uuid',[f.ids.seller,f.ids.reservation],'cleanup scope denied'));
      evidence.push(await scopeDenial(q,'DISABLE_CLEANUP','StockVersion','UPDATE','real OLD / NEW existing stock owner','UPDATE "StockVersion" SET user_id=$1::uuid WHERE user_id=$2::uuid AND variant_id=$3::uuid',[f.ids.buyer,f.ids.seller,f.ids.variant],'cleanup scope denied'));
      return {cancelled:true};
    }};
    await executeGuarded(f.runtime,d,'cleanup-scope',{value:1});expect(f.reached()).toBe(1);expect(evidence).toHaveLength(4);
    expect((await f.a.query('SELECT status,version FROM "Reservation" WHERE id=$1',[f.ids.reservation])).rows).toEqual([{status:'CANCELLED',version:1}]);
    await saveScopeDenials(f.db.schema,evidence);
  }finally{await f.close();}
});

test.each(['seller','buyer'] as const)('actual admitted disabled-%s cleanup cancels once without transfer or counterpart User locks',async(direction)=>{
  const f=await fixture(direction); try {
    const before=(await f.a.query('SELECT sold_at,due_at,original_revision_id,current_revision_id FROM "Reservation" WHERE id=$1',[f.ids.reservation])).rows[0];
    await f.db.c.query('BEGIN');
    await f.db.c.query('SELECT id FROM "User" WHERE id=$1 FOR UPDATE',[direction==='seller'?f.ids.buyer:f.ids.seller]);
    const d=f.definition;
    const accepted=await executeGuarded(f.runtime,d,'cleanup',{value:1}); expect(f.reached()).toBe(1);
    await f.db.c.query('ROLLBACK');
    expect((await f.a.query('SELECT status,version,cancellation_reason FROM "Reservation" WHERE id=$1',[f.ids.reservation])).rows[0]).toEqual({status:'CANCELLED',version:1,cancellation_reason:'DISABLED_PARTY'});
    expect((await f.a.query('SELECT sold_at,due_at,original_revision_id,current_revision_id FROM "Reservation" WHERE id=$1',[f.ids.reservation])).rows[0]).toEqual(before);
    const recovered=await executeGuarded(f.runtime,{...d,validateNew:async()=>{throw new Error('new-only');}},'cleanup',{value:1});
    expect(recovered.receipt_id).toBe(accepted.receipt_id); expect(f.reached()).toBe(1);
    for(const table of ['Transfer','SaleAllocation','LedgerEntry']) expect((await f.a.query(`SELECT count(*)::int n FROM "${table}"`)).rows[0].n).toBe(0);
    expect((await f.a.query('SELECT quantity,version FROM "Lot"')).rows).toEqual([{quantity:5,version:0}]);
    expect((await f.a.query('SELECT version FROM "StockVersion" WHERE user_id=$1',[f.ids.seller])).rows[0].version).toBe(1);
    await expect(executeGuarded(f.runtime,d,'another-key',{value:1})).rejects.toThrow(); expect(f.reached()).toBe(1);
  } finally {await f.close();}
});

test('cleanup missing finalizer and wrong disabled subject deny; fault rolls back reached cancellation',async()=>{
  const f=await fixture('buyer'); try {
    const args=['CleanupFixture.v1',f.ids.buyer,f.ids.reservation,f.ids.seller,f.ids.buyer,f.ids.variant,'manual','f'.repeat(64),randomUUID()];
    await f.a.query('BEGIN'); await f.a.query('SELECT enter_cleanup_v1($1,$2,$3,$4,$5,$6,$7,$8,$9)',args); await f.a.query('SELECT prepare_write_v1()');
    await expect(f.a.query('COMMIT')).rejects.toMatchObject({code:'42501'});
    const bad=[...args]; bad[1]=f.ids.seller;
    await expect(f.a.query('SELECT enter_cleanup_v1($1,$2,$3,$4,$5,$6,$7,$8,$9)',bad)).rejects.toMatchObject({code:'42501'});
    await expect(executeGuarded(f.runtime,{...f.definition,mutate:async(tx:Tx,id:string)=>{await f.definition.mutate(tx,id);throw new Error('FAULT');}},'fault',{value:1})).rejects.toThrow('FAULT'); expect(f.reached()).toBe(1);
    expect((await f.a.query('SELECT status,version FROM "Reservation" WHERE id=$1',[f.ids.reservation])).rows[0]).toEqual({status:'PENDING',version:0});
  } finally {await f.close();}
});

test('cleanup actual COMMIT ACK loss recovers the single cancellation and commitment release',async()=>{
  const proxy=await commitAckProxy(process.env.TEST_DATABASE_URL!);const f=await fixture('buyer',proxy.url);
  try {
    const d={...f.definition,mutate:async(tx:Tx,id:string)=>{const effect=await f.definition.mutate(tx,id);proxy.arm(false);return effect;}};
    const first=await executeGuarded(f.runtime,d,'cleanup-ack',{value:1});expect(proxy.dropped()).toBe(1);
    expect((await executeGuarded(f.runtime,{...d,validateNew:async()=>{throw new Error('stale-preview');}},'cleanup-ack',{value:1})).receipt_id).toBe(first.receipt_id);
    expect(f.reached()).toBe(1);
    expect((await f.a.query('SELECT version FROM "StockVersion" WHERE user_id=$1',[f.ids.seller])).rows[0].version).toBe(1);
    expect((await f.a.query('SELECT status,version FROM "Reservation" WHERE id=$1',[f.ids.reservation])).rows[0]).toEqual({status:'CANCELLED',version:1});
  }finally{await f.close();await proxy.close();}
});
