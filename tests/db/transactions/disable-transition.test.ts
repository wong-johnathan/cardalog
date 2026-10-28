import { expect,test,vi } from 'vitest';
import { setTimeout as delay } from 'node:timers/promises';
vi.mock('server-only',()=>({}));
import { executeGuarded } from '../../../src/server/transactions/kernel';
import type { GuardedDefinition } from '../../../src/server/transactions/kernel';
import { runtimeFixture } from './runtime-fixture';
import { completeDefinition } from './completion-definition';
import { cleanupDefinition } from './cleanup-definition';
import type { Tx } from '../../../src/server/transactions/locks';

type F=Awaited<ReturnType<typeof runtimeFixture>>;
async function register(f:F,disabled:string) {
  await f.db.c.query(`INSERT INTO "${f.db.schema}_guard".command VALUES ($1,'CleanupFixture.v1','DISABLE_CLEANUP',1),($1,'CleanupOther.v1','DISABLE_CLEANUP',1)`,[f.role]);
  await f.db.c.query(`INSERT INTO "${f.db.schema}_jobs".subject_capability VALUES ($1,$2)`,[f.role,disabled]);
}
async function blocked(f:F,pid:number) {
  for(let n=0;n<100;n++) {
    if((await f.b.query('SELECT cardinality(pg_blocking_pids($1))>0 blocked',[pid])).rows[0].blocked)return;
    await delay(10);
  }
  throw new Error('NO_OBSERVED_BLOCKER');
}
// This is explicitly a migrator synthetic transition, NOT a disable API. It
// waits on the real first User row while the fully-gated primitive runs. Only
// AFTER that primitive commits is User's one gate bypassed for the fixture
// UPDATE, flushed and restored before the next runtime primitive begins.
async function transitionAfter(f:F,first:GuardedDefinition<{value:number},unknown>,disabled:string) {
  let announce!:()=>void,release!:()=>void;
  const ready=new Promise<void>(r=>{announce=r;}),held=new Promise<void>(r=>{release=r;});
  const running=executeGuarded(f.runtime,{...first,validateNew:async(tx,input)=>{await first.validateNew(tx,input);announce();await held;}},'first-before-disable',{value:1}).then(value=>({value}),error=>({error}));
  let lock:Promise<unknown>|undefined;
  try {
    await Promise.race([ready,running.then(()=>{throw new Error('FIRST_CALLBACK_NOT_REACHED');})]);
    await f.db.c.query('BEGIN');
    const pid=(await f.db.c.query('SELECT pg_backend_pid() pid')).rows[0].pid;
    lock=f.db.c.query('SELECT id FROM "User" WHERE id=$1 FOR UPDATE',[disabled]);
    await blocked(f,pid);release();const result=await running;if('error' in result)throw result.error;await lock;
    await f.db.c.query('ALTER TABLE "User" DISABLE TRIGGER guard_admit');
    expect((await f.db.c.query('UPDATE "User" SET disabled_at=now() WHERE id=$1 AND disabled_at IS NULL',[disabled])).rowCount).toBe(1);
    await f.db.c.query('SET CONSTRAINTS ALL IMMEDIATE');
    await f.db.c.query('ALTER TABLE "User" ENABLE TRIGGER guard_admit');await f.db.c.query('COMMIT');
  }finally{release();await running;await lock;await f.db.c.query('ROLLBACK');}
}

test.each(['seller','buyer'] as const)('confirm first then actual synthetic %s-disable then cleanup cannot cancel completed truth',async(direction)=>{
  const f=await runtimeFixture();try {
    const disabled=f.ids[direction];await register(f,disabled);
    await transitionAfter(f,completeDefinition(f),disabled);
    const before=(await f.a.query('SELECT to_jsonb(r) row FROM "Reservation" r')).rows;
    let reached=0;
    const cleanup=cleanupDefinition(f,disabled);
    await expect(executeGuarded(f.runtime,{...cleanup,mutate:async(tx,id)=>{reached++;return cleanup.mutate(tx,id);}},'post-confirm-cleanup',{value:1})).rejects.toThrow('cleanup target is terminal');
    expect(reached).toBe(0);expect((await f.a.query('SELECT to_jsonb(r) row FROM "Reservation" r')).rows).toEqual(before);
    for(const table of ['Transfer','SaleAllocation','LedgerEntry'])expect((await f.a.query(`SELECT count(*)::int n FROM "${table}"`)).rows[0].n).toBe(1);
    expect((await f.a.query('SELECT count(*)::int n FROM "MutationReceipt" WHERE command=\'CleanupFixture.v1\'')).rows[0].n).toBe(0);
    expect((await f.a.query('SELECT quantity,unit_cost_cents::text cost FROM "Lot" WHERE source_tx_id IS NOT NULL')).rows).toEqual([{quantity:2,cost:'150'}]);
  }finally{await f.close();}
});

test('admitted cost correction precedes waiting synthetic seller disable and cleanup, retaining original evidence and no pending finance',async()=>{
  const f=await runtimeFixture();try {
    await register(f,f.ids.seller);
    await f.db.c.query(`INSERT INTO "${f.db.schema}_guard".command VALUES ($1,'CostTransition.v1','COST_RECONCILE',1)`,[f.role]);
    await f.db.c.query(`GRANT INSERT ON "CostCorrection","ReservationRevision","ReservationAllocation" TO "${f.role}"`);
    const d={...f.definition,command:'CostTransition.v1',
      discover:async()=>({kind:'COST_RECONCILE' as const,seller:f.ids.seller,variant:f.ids.variant,lot_ids:[f.ids.lot],listing_ids:[f.ids.listing],reservation_ids:[f.ids.reservation]}),
      mutate:async(tx:Tx,id:string)=>{
        const [next]=await tx.$queryRawUnsafe<{revision:string;allocation:string}[]>('SELECT md5($1::text||$2::text)::uuid revision,md5($1::text||$3::text)::uuid allocation',id,f.ids.reservation,f.ids.allocation);
        expect(await tx.$executeRawUnsafe(`INSERT INTO "CostCorrection"(id,lot_id,before_cents,after_cents,before_provenance,after_provenance,prior_cost_version,reason,actor_id,created_receipt_id) SELECT $1::uuid,id,unit_cost_cents,250,cost_provenance,'RECORDED',cost_version,'fixture',$2::uuid,$1::uuid FROM "Lot" WHERE id=$3::uuid`,id,f.ids.seller,f.ids.lot)).toBe(1);
        expect(await tx.$executeRawUnsafe(`UPDATE "Lot" SET unit_cost_cents=250,cost_version=cost_version+1 WHERE id=$1::uuid`,f.ids.lot)).toBe(1);
        expect(await tx.$executeRawUnsafe(`INSERT INTO "ReservationRevision"(id,reservation_id,revision_no,quantity,agreed_unit_price_cents,effective_cost_total_cents,recorded_quantity,defaulted_quantity,actor_id,cause,prior_revision_id,cost_correction_id) VALUES ($1::uuid,$2::uuid,2,2,150,500,2,0,$3::uuid,'COST_RECONCILE',$4::uuid,$5::uuid)`,next!.revision,f.ids.reservation,f.ids.seller,f.ids.revision,id)).toBe(1);
        expect(await tx.$executeRawUnsafe(`INSERT INTO "ReservationAllocation" SELECT $1::uuid,reservation_id,$3::uuid,lot_id,seller_id,variant_id,condition,ordinal,quantity,250,'RECORDED',250,false,1,lot_version_at_accept FROM "ReservationAllocation" WHERE id=$2::uuid`,next!.allocation,f.ids.allocation,next!.revision)).toBe(1);
        expect(await tx.$executeRawUnsafe(`UPDATE "Reservation" SET current_revision_id=$1::uuid,version=version+1 WHERE id=$2::uuid`,next!.revision,f.ids.reservation)).toBe(1);
        expect(await tx.$executeRawUnsafe('UPDATE "StockVersion" SET version=version+1 WHERE user_id=$1::uuid AND variant_id=$2::uuid',f.ids.seller,f.ids.variant)).toBe(1);
        expect(await tx.$executeRawUnsafe(`INSERT INTO "Outbox" VALUES ($1::uuid,'CostReconciled','{}','CostCorrection',$1::uuid,0,'PENDING',0)`,id)).toBe(1);
        return {resource_kind:'CostCorrection',resource_id:id,result_version:1,outcome:'ACCEPTED'};
      },project:async()=>({updated:true})};
    await transitionAfter(f,d,f.ids.seller);
    await executeGuarded(f.runtime,cleanupDefinition(f,f.ids.seller),'after-cost-disable',{value:1});
    expect((await f.a.query('SELECT status,version,original_revision_id FROM "Reservation"')).rows).toEqual([{status:'CANCELLED',version:2,original_revision_id:f.ids.revision}]);
    expect((await f.a.query('SELECT effective_cost_total_cents::text cost FROM "ReservationRevision" WHERE id=$1',[f.ids.revision])).rows).toEqual([{cost:'200'}]);
    expect((await f.a.query('SELECT effective_cost_total_cents::text cost FROM "ReservationRevision" WHERE prior_revision_id=$1',[f.ids.revision])).rows).toEqual([{cost:'500'}]);
    for(const table of ['Transfer','SaleAllocation','LedgerEntry'])expect((await f.a.query(`SELECT count(*)::int n FROM "${table}"`)).rows[0].n).toBe(0);
  }finally{await f.close();}
});

test('competing different registered cleanup command and key scopes produce one business cancellation, not delivery-key uniqueness',async()=>{
  const f=await runtimeFixture();let release!:()=>void;let first:Promise<unknown>|undefined,second:Promise<unknown>|undefined;
  try {
    await register(f,f.ids.buyer);
    await f.db.c.query('ALTER TABLE "User" DISABLE TRIGGER guard_admit');await f.db.c.query('UPDATE "User" SET disabled_at=now() WHERE id=$1',[f.ids.buyer]);await f.db.c.query('ALTER TABLE "User" ENABLE TRIGGER guard_admit');
    let announce!:()=>void,foundPid!:(n:number)=>void,reachedA=0,reachedB=0;
    const ready=new Promise<void>(r=>{announce=r;}),held=new Promise<void>(r=>{release=r;}),pidReady=new Promise<number>(r=>{foundPid=r;});
    const d=cleanupDefinition(f,f.ids.buyer);
    first=executeGuarded(f.runtime,{...d,validateNew:async()=>{announce();await held;},mutate:async(tx,id)=>{reachedA++;return d.mutate(tx,id);}},'independent-key-A',{value:1}).then(value=>({value}),error=>({error}));
    await Promise.race([ready,first.then(()=>{throw new Error('FIRST_NOT_READY');})]);
    second=executeGuarded(f.runtime,{...d,command:'CleanupOther.v1',discover:async(tx)=>{const [p]=await tx.$queryRawUnsafe<{pid:number}[]>('SELECT pg_backend_pid() pid');foundPid(p!.pid);return d.discover();},mutate:async(tx,id)=>{reachedB++;return d.mutate(tx,id);}},'independent-key-B',{value:1}).then(value=>({value}),error=>({error}));
    await blocked(f,await pidReady);release();expect(await first).toHaveProperty('value');expect(await second).toHaveProperty('error');
    expect(reachedA).toBe(1);expect(reachedB).toBe(0);
    expect((await f.a.query('SELECT status,version FROM "Reservation"')).rows).toEqual([{status:'CANCELLED',version:1}]);
    expect((await f.a.query('SELECT count(*)::int n FROM "MutationReceipt" WHERE command IN (\'CleanupFixture.v1\',\'CleanupOther.v1\')')).rows[0].n).toBe(1);
    for(const table of ['Transfer','SaleAllocation','LedgerEntry'])expect((await f.a.query(`SELECT count(*)::int n FROM "${table}"`)).rows[0].n).toBe(0);
  }finally{release?.();await first;await second;await f.close();}
});
