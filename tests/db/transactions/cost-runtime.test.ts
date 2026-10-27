import { expect, test, vi } from "vitest";
vi.mock('server-only',()=>({}));
import { executeGuarded, type GuardedDefinition } from "../../../src/server/transactions/kernel";
import type { Tx } from "../../../src/server/transactions/locks";
import { anotherDealFixture } from "../schema/cost-fixture";
import { runtimeFixture } from "./runtime-fixture";
import { cleanupDefinition } from "./cleanup-definition";
import { completeDefinition } from "./completion-definition";
import { completionFixture } from "../schema/completion-fixture";
import { setTimeout as delay } from "node:timers/promises";
import { commitAckProxy } from "./commit-proxy";
import { randomUUID } from 'node:crypto';
import { denyClone,prismaQuery,saveScopeDenials,scopeDenial,type ScopeDenial } from './scope-denial';
import { seed } from '../schema/fixtures';

async function fixture(cents:number|null,connectionString?:string,differentBuyer=false) {
  const f=await runtimeFixture(connectionString?{connectionString}:{});
  const tables=['Reservation','ReservationRevision','ReservationAllocation','Listing','MutationReceipt',...(differentBuyer?['User']:[])];
  for(const t of tables) await f.db.c.query(`ALTER TABLE "${t}" DISABLE TRIGGER guard_admit`);
  await f.db.c.query('ALTER TABLE "MutationReceipt" DISABLE TRIGGER guard_fresh_receipt');
  await f.db.c.query('BEGIN');
  const otherBuyer=differentBuyer?randomUUID():f.ids.buyer;
  if(differentBuyer)await f.db.c.query('INSERT INTO "User"(id) VALUES($1)',[otherBuyer]);
  const other=await anotherDealFixture(f.db.c,f.ids,f.ids.seller,otherBuyer,f.ids.lot);
  await f.db.c.query('COMMIT');
  for(const t of tables) await f.db.c.query(`ALTER TABLE "${t}" ENABLE TRIGGER guard_admit`);
  await f.db.c.query('ALTER TABLE "MutationReceipt" ENABLE TRIGGER guard_fresh_receipt');
  const installed=(await f.db.c.query("SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname=$1 AND proname='enter_cost_v1'",[f.db.schema])).rowCount;
  if(installed) await f.db.c.query(`INSERT INTO "${f.db.schema}_guard".command VALUES ($1,'CostFixture.v1','COST_RECONCILE',1)`,[f.role]);
  await f.db.c.query(`GRANT INSERT ON "CostCorrection","ReservationRevision","ReservationAllocation" TO "${f.role}"`);
  await f.db.c.query(`GRANT SELECT ON "CostCorrection" TO "${f.role}"`);
  let reached=0;
  const provenance=cents===null?'UNKNOWN':cents===0?'RECORDED_ZERO':'RECORDED';
  const definition={...f.definition,command:'CostFixture.v1',
    discover:async()=>({kind:'COST_RECONCILE' as const,seller:f.ids.seller,variant:f.ids.variant,lot_ids:[f.ids.lot],listing_ids:[f.ids.listing,other.listing],reservation_ids:[f.ids.reservation,other.reservation]}),
    mutate:async(tx:Tx,id:string)=>{
      reached++;
      await tx.$executeRawUnsafe(`INSERT INTO "CostCorrection"(id,lot_id,before_cents,after_cents,before_provenance,after_provenance,prior_cost_version,reason,actor_id,created_receipt_id) SELECT $1::uuid,id,unit_cost_cents,$2::bigint,cost_provenance,$3::"CostProvenance",cost_version,'fixture',$4::uuid,$1::uuid FROM "Lot" WHERE id=$5::uuid`,id,cents,provenance,f.ids.seller,f.ids.lot);
      await tx.$executeRawUnsafe(`UPDATE "Lot" SET unit_cost_cents=$1::bigint,cost_provenance=$2::"CostProvenance",cost_version=cost_version+1 WHERE id=$3::uuid`,cents,provenance,f.ids.lot);
      const pending=await tx.$queryRawUnsafe<{id:string}[]>(`SELECT r.id FROM "Reservation" r WHERE r.status='PENDING' AND r.seller_id=$1::uuid AND r.variant_id=$2::uuid AND EXISTS(SELECT 1 FROM "ReservationAllocation" a WHERE a.reservation_id=r.id AND a.revision_id=r.current_revision_id AND a.lot_id=$3::uuid) ORDER BY r.id`,f.ids.seller,f.ids.variant,f.ids.lot);
      for(const {id:target} of pending) {
        await tx.$executeRawUnsafe(`INSERT INTO "ReservationRevision"(id,reservation_id,revision_no,quantity,agreed_unit_price_cents,effective_cost_total_cents,recorded_quantity,defaulted_quantity,actor_id,cause,prior_revision_id,cost_correction_id) SELECT md5($1::text||r.id::text)::uuid,r.id,v.revision_no+1,v.quantity,v.agreed_unit_price_cents,v.quantity*coalesce($2::bigint,0),CASE WHEN $2::bigint IS NULL THEN 0 ELSE v.quantity END,CASE WHEN $2::bigint IS NULL THEN v.quantity ELSE 0 END,$3::uuid,'COST_RECONCILE',v.id,$1::uuid FROM "Reservation" r JOIN "ReservationRevision" v ON v.id=r.current_revision_id WHERE r.id=$4::uuid`,id,cents,f.ids.seller,target);
        await tx.$executeRawUnsafe(`INSERT INTO "ReservationAllocation" SELECT md5($1::text||a.id::text)::uuid,a.reservation_id,md5($1::text||a.reservation_id::text)::uuid,a.lot_id,a.seller_id,a.variant_id,a.condition,a.ordinal,a.quantity,$2::bigint,$3::"CostProvenance",coalesce($2::bigint,0),$2::bigint IS NULL,a.lot_cost_version+1,a.lot_version_at_accept FROM "ReservationAllocation" a JOIN "Reservation" r ON r.id=a.reservation_id AND r.current_revision_id=a.revision_id WHERE r.id=$4::uuid`,id,cents,provenance,target);
        await tx.$executeRawUnsafe(`UPDATE "Reservation" SET current_revision_id=md5($1::text||id::text)::uuid,version=version+1 WHERE id=$2::uuid`,id,target);
      }
      await tx.$executeRawUnsafe(`UPDATE "StockVersion" SET version=version+1 WHERE user_id=$1::uuid AND variant_id=$2::uuid`,f.ids.seller,f.ids.variant);
      await tx.$executeRawUnsafe(`INSERT INTO "Outbox" VALUES ($1::uuid,'CostReconciled','{}','CostCorrection',$1::uuid,0,'PENDING',0)`,id);
      const [lot]=await tx.$queryRawUnsafe<{cost_version:number}[]>('SELECT cost_version FROM "Lot" WHERE id=$1::uuid',f.ids.lot);
      return {resource_kind:'CostCorrection',resource_id:id,result_version:lot!.cost_version,outcome:'ACCEPTED'};
    },project:async()=>({updated:true})};
  return {...f,base:f,definition,other,otherBuyer,reached:()=>reached};
}

test('COST_RECONCILE all eight declared operations reach specific scope denial and canonical all-affected seal',async()=>{
  const f=await fixture(250),evidence:ScopeDenial[]=[];
  try {
    const d={...f.definition,project:async(tx:Tx,accepted:{resource_id:string})=>{
      const q=prismaQuery(tx),id=accepted.resource_id;
      for(const [table,where,args,changes] of [
        ['CostCorrection','id=$1::uuid',[id],{id:randomUUID()}],
        ['ReservationRevision','cost_correction_id=$1::uuid AND reservation_id=$2::uuid',[id,f.ids.reservation],{id:randomUUID()}],
        ['ReservationAllocation','revision_id=md5($1::text||$2::text)::uuid',[id,f.ids.reservation],{revision_id:f.ids.revision}],
        ['Outbox','id=$1::uuid',[id],{effect_id:f.ids.reservation}],
        ['MutationReceipt','id=$1::uuid',[id],{id:randomUUID()}],
      ] as [string,string,unknown[],Record<string,unknown>][])evidence.push(await denyClone(q,'COST_RECONCILE',table,where,args,changes,'cost scope denied'));
      for(const [table,sql,args] of [
        ['Lot','UPDATE "Lot" SET user_id=$1::uuid WHERE id=$2::uuid',[f.ids.buyer,f.ids.lot]],
        ['Reservation','UPDATE "Reservation" SET buyer_id=$1::uuid WHERE id=$2::uuid',[f.ids.seller,f.ids.reservation]],
        ['StockVersion','UPDATE "StockVersion" SET user_id=$1::uuid WHERE user_id=$2::uuid AND variant_id=$3::uuid',[f.ids.buyer,f.ids.seller,f.ids.variant]],
      ] as [string,string,unknown[]][])evidence.push(await scopeDenial(q,'COST_RECONCILE',table,'UPDATE','real OLD / NEW existing User',sql,args,'cost scope denied'));
      return {updated:true};
    }};
    await executeGuarded(f.runtime,d,'cost-scope',{value:1});expect(f.reached()).toBe(1);expect(evidence).toHaveLength(8);
    expect((await f.a.query('SELECT cost_version FROM "Lot" WHERE id=$1',[f.ids.lot])).rows).toEqual([{cost_version:1}]);
    await saveScopeDenials(f.db.schema,evidence);
  }finally{await f.close();}
});

test('multi-listing pending cost correction locks every affected row for different buyers, never buyer Users or another variant',async()=>{
  const f=await fixture(250,undefined,true);try {
    // seed() uses a fixed catalogue display name. Namespace the first fixture
    // before a second full synthetic history, rather than suppressing uniqueness.
    await f.db.c.query('ALTER TABLE "Card" DISABLE TRIGGER guard_admit');
    await f.db.c.query('UPDATE "Card" SET name=$1 WHERE id=$2',['first-fixture',f.ids.card]);
    await f.db.c.query('ALTER TABLE "Card" ENABLE TRIGGER guard_admit');
    const unrelated=await seed(f.db.c);

    await f.db.c.query('ALTER TABLE "StockVersion" DISABLE TRIGGER guard_admit');
    await f.db.c.query('INSERT INTO "StockVersion" VALUES($1,$2,0)',[f.ids.seller,unrelated.variant]);
    await f.db.c.query('ALTER TABLE "StockVersion" ENABLE TRIGGER guard_admit');
    let callbacks=0;
    const d={...f.definition,validateNew:async()=>{
      callbacks++;
      const probes:[string,unknown[],boolean][]=[
        ['SELECT id FROM "User" WHERE id=$1 FOR UPDATE NOWAIT',[f.ids.seller],true],
        ...[f.ids.buyer,f.otherBuyer].map(id=>['SELECT id FROM "User" WHERE id=$1 FOR UPDATE NOWAIT',[id],false] as [string,unknown[],boolean]),
        ...[f.ids.listing,f.other.listing].map(id=>['SELECT id FROM "Listing" WHERE id=$1 FOR UPDATE NOWAIT',[id],true] as [string,unknown[],boolean]),
        ...[f.ids.reservation,f.other.reservation].map(id=>['SELECT id FROM "Reservation" WHERE id=$1 FOR UPDATE NOWAIT',[id],true] as [string,unknown[],boolean]),
        ['SELECT id FROM "Reservation" WHERE id=$1 FOR UPDATE NOWAIT',[unrelated.reservation],false],
        ['SELECT id FROM "Lot" WHERE id=$1 FOR UPDATE NOWAIT',[f.ids.lot],true],
        ['SELECT version FROM "StockVersion" WHERE user_id=$1 AND variant_id=$2 FOR UPDATE NOWAIT',[f.ids.seller,f.ids.variant],true],
        ['SELECT version FROM "StockVersion" WHERE user_id=$1 AND variant_id=$2 FOR UPDATE NOWAIT',[f.ids.seller,unrelated.variant],false],
      ];
      for(const [sql,args,blocked] of probes){
        // Independent privileged observer: runtime has no User UPDATE rights,
        // so a runtime NOWAIT would prove only ACL denial, not held row locks.
        await f.db.c.query('BEGIN');
        if(blocked)await expect(f.db.c.query(sql,args)).rejects.toMatchObject({code:'55P03'});
        else expect((await f.db.c.query(sql,args)).rowCount).toBe(1);
        await f.db.c.query('ROLLBACK');
      }
    }};
    await executeGuarded(f.runtime,d,'multi-buyer-correction',{value:1});expect(callbacks).toBe(1);expect(f.reached()).toBe(1);
    expect((await f.a.query('SELECT version FROM "Reservation" WHERE id=ANY($1::uuid[])',[[f.ids.reservation,f.other.reservation]])).rows).toEqual([{version:1},{version:1}]);
    expect((await f.a.query('SELECT version FROM "Reservation" WHERE id=$1',[unrelated.reservation])).rows).toEqual([{version:0}]);
    expect((await f.a.query('SELECT version FROM "StockVersion" WHERE user_id=$1 AND variant_id=$2',[f.ids.seller,unrelated.variant])).rows).toEqual([{version:0}]);
    expect((await f.a.query('SELECT count(*)::int n FROM "LedgerEntry"')).rows[0].n).toBe(0);
  }finally{await f.b.query('ROLLBACK');await f.close();}
});

test.each([250,0,null])('seller-only runtime cost reconcile updates ALL pending accepted evidence (%s) and preserves original costs',async(cents)=>{
  const f=await fixture(cents); try {
    const result=await executeGuarded(f.runtime,f.definition,'cost',{value:1}); expect(f.reached()).toBe(1);
    const rows=(await f.a.query('SELECT r.version,v.effective_cost_total_cents::text cost,v.defaulted_quantity FROM "Reservation" r JOIN "ReservationRevision" v ON v.id=r.current_revision_id ORDER BY r.id')).rows;
    expect(rows).toEqual([1,2].map(()=>({version:1,cost:String(2*(cents??0)),defaulted_quantity:cents===null?2:0})));
    expect((await f.a.query('SELECT effective_cost_total_cents::text cost FROM "ReservationRevision" WHERE id=ANY($1::uuid[])',[[f.ids.revision,f.other.revision]])).rows).toEqual([{cost:'200'},{cost:'200'}]);
    const recovered=await executeGuarded(f.runtime,{...f.definition,validateNew:async()=>{throw new Error('new-only');}},'cost',{value:1});
    expect(recovered.receipt_id).toBe(result.receipt_id); expect(f.reached()).toBe(1);
    expect((await f.a.query('SELECT count(*)::int n FROM "LedgerEntry"')).rows[0].n).toBe(0);
  } finally {await f.close();}
});

test('cost correction fault rolls back audit, accepted successors, lot and receipt atomically',async()=>{
  const f=await fixture(250); try {
    const definition={...f.definition,mutate:async(tx:Tx,id:string)=>{await f.definition.mutate(tx,id); throw new Error('FAULT');}};
    await expect(executeGuarded(f.runtime,definition,'fault',{value:1})).rejects.toThrow('FAULT'); expect(f.reached()).toBe(1);
    expect((await f.a.query('SELECT unit_cost_cents::text cost,cost_version FROM "Lot" WHERE id=$1',[f.ids.lot])).rows[0]).toEqual({cost:'100',cost_version:0});
    expect((await f.a.query('SELECT count(*)::int n FROM "CostCorrection"')).rows[0].n).toBe(0);
  } finally {await f.close();}
});

type F=Awaited<ReturnType<typeof fixture>>;
type Definition=GuardedDefinition<{value:number},unknown>;
test('serialized pre-discover child rejection preserves original failure and joins both children',async()=>{
  const f=await fixture(250);
  try {
    const start=performance.now();
    await expect(serialized(f,f.definition,{...f.definition,command:'invalid-command'})).rejects.toThrow('INVALID_COMMAND');
    expect(performance.now()-start).toBeLessThan(5000);
    // A is deliberately released to COMMIT, not rolled back. B never enters.
    expect((await f.a.query('SELECT count(*)::int n FROM "CostCorrection"')).rows[0].n).toBe(1);
    expect((await f.a.query('SELECT client_key FROM "MutationReceipt" WHERE command=\'CostFixture.v1\'')).rows).toEqual([{client_key:'race-first'}]);
    expect((await f.db.c.query(`SELECT count(*)::int n FROM "${f.db.schema}_guard".context WHERE client_key='race-second'`)).rows[0].n).toBe(0);
    await f.db.c.query('BEGIN');
    expect((await f.db.c.query('SELECT id FROM "User" WHERE id=$1 FOR UPDATE NOWAIT',[f.ids.seller])).rowCount).toBe(1);
    expect((await f.db.c.query('SELECT id FROM "Lot" WHERE id=$1 FOR UPDATE NOWAIT',[f.ids.lot])).rowCount).toBe(1);
    expect((await f.db.c.query('SELECT version FROM "StockVersion" WHERE user_id=$1 AND variant_id=$2 FOR UPDATE NOWAIT',[f.ids.seller,f.ids.variant])).rowCount).toBe(1);
    expect((await f.db.c.query('SELECT id FROM "Listing" WHERE id=ANY($1::uuid[]) FOR UPDATE NOWAIT',[[f.ids.listing,f.other.listing]])).rowCount).toBe(2);
    expect((await f.db.c.query('SELECT id FROM "Reservation" WHERE id=ANY($1::uuid[]) FOR UPDATE NOWAIT',[[f.ids.reservation,f.other.reservation]])).rowCount).toBe(2);
    await f.db.c.query('ROLLBACK');
  } finally {await f.close();}
});
async function serialized(f:F,first:Definition,second:Definition,secondForbidden=false) {
  let announce!:()=>void, release!:()=>void, foundPid!:(pid:number)=>void;
  const entered=new Promise<void>(r=>{announce=r;});
  const held=new Promise<void>(r=>{release=r;});
  const pidReady=new Promise<number>(r=>{foundPid=r;});
  const stages:{stage:string;ms:number}[]=[],started=performance.now();
  const mark=(stage:string)=>stages.push({stage,ms:performance.now()-started});
  const ownedPids=new Set<number>();
  let diagnostic:Promise<void>|undefined;
  const snapshot=async()=>{
    const pids=[...ownedPids];
    if(!pids.length)return;
    const waits=(await f.db.c.query('SELECT pid,wait_event_type,wait_event,pg_blocking_pids(pid) blockers FROM pg_stat_activity WHERE pid=ANY($1::int[])',[pids])).rows;
    const locks=(await f.db.c.query('SELECT pid,locktype,mode,granted,relation::regclass::text relation FROM pg_locks WHERE pid=ANY($1::int[])',[pids])).rows;
    console.info('serialized owned near-deadline',JSON.stringify({ms:performance.now()-started,waits,locks}));
  };
  const timer=setTimeout(()=>{diagnostic=snapshot().catch(()=>{mark('diagnostic.failed');});},12000);timer.unref();
  mark('first.start');
  const a=executeGuarded(f.runtime,{...first,discover:async(tx,input)=>{const [row]=await tx.$queryRawUnsafe<{pid:number}[]>('SELECT pg_backend_pid() pid');ownedPids.add(row!.pid);mark('first.discovery');return first.discover(tx,input);},authorize:async(tx,input)=>{mark('first.entry.complete');await first.authorize(tx,input);},validateNew:async(tx,input)=>{await first.validateNew(tx,input);mark('first.prepare.READY');announce();await held;},project:async(tx,effect,input)=>{const current=await first.project(tx,effect,input);mark('first.DML.receipt.project.complete');return current;}},'race-first',{value:1});
  const settledA=a.then(value=>({value}),error=>({error}));
  let settledB:Promise<unknown>|undefined;
  try {
    await Promise.race([entered,settledA.then(result=>{if('error' in result)throw result.error;throw new Error('first never reached READY');})]);
    mark('second.start');
    const b=executeGuarded(f.runtime,{...second,discover:async(tx,input)=>{const [row]=await tx.$queryRawUnsafe<{pid:number}[]>('SELECT pg_backend_pid() pid');ownedPids.add(row!.pid);mark('second.PID.discovery');foundPid(row!.pid);return second.discover(tx,input);},authorize:async(tx,input)=>{mark('second.entry.complete');await second.authorize(tx,input);},validateNew:async(tx,input)=>{mark('second.prepare.READY');await second.validateNew(tx,input);},project:async(tx,effect,input)=>{const current=await second.project(tx,effect,input);mark('second.DML.receipt.project.complete');return current;}},'race-second',{value:1});
    settledB=b.then(value=>({value}),error=>({error}));
    const pid=await Promise.race([pidReady,settledB.then(result=>{
      if(result && typeof result==='object' && 'error' in result)throw result.error;
      throw new Error('second settled before required PID discovery');
    })]);
    let blocked=false;
    for(let n=0;n<100;n++) {blocked=(await f.db.c.query('SELECT cardinality(pg_blocking_pids($1))>0 blocked',[pid])).rows[0].blocked;if(blocked)break;await delay(10);}
    mark('second.blocker-observed');
    expect(blocked).toBe(true);
    mark('release.normal');release();
    const [firstResult,secondResult]=await Promise.all([settledA,settledB]);
    expect(firstResult).toHaveProperty('value');
    if(secondForbidden) expect(secondResult).toMatchObject({error:{message:expect.stringContaining('FORBIDDEN')}});
    else expect(secondResult).toHaveProperty('value');
  } finally {
    clearTimeout(timer);
    mark('release');release();
    await Promise.all([settledA.then(()=>mark('first.settled')),settledB?.then(()=>mark('second.settled'))]);
    await diagnostic;
    console.info('serialized stages',JSON.stringify(stages));
  }
}

function confirmation(f:F):Definition {
  const d=completeDefinition(f.base);
  return {...d,mutate:async(tx,id)=>{
    const [row]=await tx.$queryRawUnsafe<{allocation:typeof f.ids.allocation}[]>(`SELECT a.id allocation FROM "ReservationAllocation" a JOIN "Reservation" r ON r.id=a.reservation_id AND r.current_revision_id=a.revision_id WHERE r.id=$1::uuid`,f.ids.reservation);
    await completionFixture({query:(sql,params)=>tx.$executeRawUnsafe(sql.replace("completed_cause='BUYER',version=1","completed_cause='BUYER',version=version+1"),...params)},{...f.ids,allocation:row!.allocation},undefined,id);
    await tx.$executeRawUnsafe('UPDATE "StockVersion" SET version=version+1 WHERE variant_id=$1::uuid',f.ids.variant);
    await tx.$executeRawUnsafe(`INSERT INTO "Outbox" VALUES ($1::uuid,'Completed','{}','Reservation',$2::uuid,0,'PENDING',0)`,id,f.ids.reservation);
    const [r]=await tx.$queryRawUnsafe<{version:number}[]>('SELECT version FROM "Reservation" WHERE id=$1::uuid',f.ids.reservation);
    return {resource_kind:'Reservation',resource_id:f.ids.reservation,result_version:r!.version,outcome:'COMPLETED'};
  }};
}

test.each([false,true])('correction vs confirm visibly serializes both orders (confirm first=%s) without rebasing completed history',async(confirmFirst)=>{
  const f=await fixture(250); try {
    const confirm=confirmation(f);
    await serialized(f,confirmFirst?confirm:f.definition,confirmFirst?f.definition:confirm);
    expect((await f.a.query('SELECT cost_cents::text cost FROM "LedgerEntry"')).rows).toEqual([{cost:confirmFirst?'200':'500'}]);
    expect((await f.a.query('SELECT count(*)::int n FROM "Transfer"')).rows[0].n).toBe(1);
    expect((await f.a.query('SELECT unit_cost_cents::text cost FROM "Lot" WHERE source_tx_id IS NOT NULL')).rows).toEqual([{cost:'150'}]);
    expect((await f.a.query('SELECT effective_cost_total_cents::text cost FROM "ReservationRevision" WHERE id=$1',[f.ids.revision])).rows[0].cost).toBe('200');
  } finally {await f.close();}
});

test.each([false,true])('buyer-disabled correction vs cleanup visibly serializes both orders (cleanup first=%s)',async(cleanupFirst)=>{
  const f=await fixture(250); try {
    await f.db.c.query('ALTER TABLE "User" DISABLE TRIGGER guard_admit');
    await f.db.c.query('UPDATE "User" SET disabled_at=now() WHERE id=$1',[f.ids.buyer]);
    await f.db.c.query('ALTER TABLE "User" ENABLE TRIGGER guard_admit');
    await f.db.c.query(`INSERT INTO "${f.db.schema}_guard".command VALUES ($1,'CleanupFixture.v1','DISABLE_CLEANUP',1)`,[f.role]);
    await f.db.c.query(`INSERT INTO "${f.db.schema}_jobs".subject_capability VALUES ($1,$2)`,[f.role,f.ids.buyer]);
    const cleanup=cleanupDefinition(f.base,f.ids.buyer);
    await serialized(f,cleanupFirst?cleanup:f.definition,cleanupFirst?f.definition:cleanup);
    expect((await f.a.query('SELECT status FROM "Reservation" WHERE id=$1',[f.ids.reservation])).rows[0].status).toBe('CANCELLED');
    expect((await f.a.query('SELECT count(*)::int n FROM "Transfer"')).rows[0].n).toBe(0);
    expect((await f.a.query('SELECT unit_cost_cents::text cost,quantity FROM "Lot"')).rows).toEqual([{cost:'250',quantity:5}]);
    expect(f.reached()).toBe(1);
  } finally {await f.close();}
});

test.each(['audit','lot','revision','allocation','reservation'] as const)('reached cost %s-stage fault rolls the entire bundle back',async(stage)=>{
  const f=await fixture(250);try {
    const prefix={audit:'INSERT INTO "CostCorrection"',lot:'UPDATE "Lot"',revision:'INSERT INTO "ReservationRevision"',allocation:'INSERT INTO "ReservationAllocation"',reservation:'UPDATE "Reservation"'}[stage];
    let reached=false;
    const d={...f.definition,mutate:async(tx:Tx,id:string)=>{
      const faulted=new Proxy(tx,{get(target,property){if(property!=='$executeRawUnsafe')return Reflect.get(target,property);return async(sql:string,...args:unknown[])=>{const result=await target.$executeRawUnsafe(sql,...args);if(sql.startsWith(prefix)){reached=true;throw new Error('STAGE_FAULT');}return result;};}});
      return f.definition.mutate(faulted,id);
    }};
    await expect(executeGuarded(f.runtime,d,'stage',{value:1})).rejects.toThrow('STAGE_FAULT');expect(reached).toBe(true);
    expect((await f.a.query('SELECT cost_version FROM "Lot"')).rows).toEqual([{cost_version:0}]);
    expect((await f.a.query('SELECT count(*)::int n FROM "CostCorrection"')).rows[0].n).toBe(0);
    expect((await f.a.query('SELECT version FROM "Reservation"')).rows.map(r=>r.version)).toEqual([0,0]);
  }finally{await f.close();}
});

test('seller-disabled cleanup vs correction visibly blocks then rejects current authorization, never disguising missing recipe as safety',async()=>{
  const f=await fixture(250);try {
    await f.db.c.query('ALTER TABLE "User" DISABLE TRIGGER guard_admit');
    await f.db.c.query('UPDATE "User" SET disabled_at=now() WHERE id=$1',[f.ids.seller]);
    await f.db.c.query('ALTER TABLE "User" ENABLE TRIGGER guard_admit');
    await f.db.c.query(`INSERT INTO "${f.db.schema}_guard".command VALUES ($1,'CleanupFixture.v1','DISABLE_CLEANUP',1)`,[f.role]);
    await f.db.c.query(`INSERT INTO "${f.db.schema}_jobs".subject_capability VALUES ($1,$2)`,[f.role,f.ids.seller]);
    await serialized(f,cleanupDefinition(f.base,f.ids.seller),f.definition,true);
    expect(f.reached()).toBe(0);
    expect((await f.a.query('SELECT count(*)::int n FROM "CostCorrection"')).rows[0].n).toBe(0);
    expect((await f.a.query('SELECT status,version FROM "Reservation" WHERE id=$1',[f.ids.reservation])).rows[0]).toEqual({status:'CANCELLED',version:1});
  }finally{await f.close();}
});

test('cost partial affected-set omission fails final seal, and OLD/NEW parent changes fail immediate admission',async()=>{
  const f=await fixture(250);try {
    const partial={...f.definition,mutate:async(tx:Tx,id:string)=>{
      const omitted=new Proxy(tx,{get(target,property){if(property!=='$executeRawUnsafe')return Reflect.get(target,property);return (sql:string,...args:unknown[])=>sql.startsWith('UPDATE "Reservation"')&&args.includes(f.other.reservation)?Promise.resolve(0):target.$executeRawUnsafe(sql,...args);}});
      return f.definition.mutate(omitted,id);
    }};
    await expect(executeGuarded(f.runtime,partial,'partial',{value:1})).rejects.toThrow('cost truth mismatch');expect(f.reached()).toBe(1);
    const invalid={...f.definition,mutate:async(tx:Tx,id:string)=>{
      await f.definition.mutate(tx,id);
      await tx.$executeRawUnsafe('UPDATE "Lot" SET user_id=$1::uuid WHERE id=$2::uuid',f.ids.buyer,f.ids.lot);
      throw new Error('unreachable');
    }};
    await expect(executeGuarded(f.runtime,invalid,'parent',{value:1})).rejects.toThrow('cost scope denied');expect(f.reached()).toBe(2);
  }finally{await f.close();}
});

test('buyer cleanup changes the discovered pending set before cost stock acquisition; cost restarts complete plan without partial audit',async()=>{
  const f=await fixture(250);try {
    await f.db.c.query('ALTER TABLE "User" DISABLE TRIGGER guard_admit');
    await f.db.c.query('UPDATE "User" SET disabled_at=now() WHERE id=$1',[f.ids.buyer]);
    await f.db.c.query('ALTER TABLE "User" ENABLE TRIGGER guard_admit');
    await f.db.c.query(`INSERT INTO "${f.db.schema}_guard".command VALUES ($1,'CleanupFixture.v1','DISABLE_CLEANUP',1)`,[f.role]);
    await f.db.c.query(`INSERT INTO "${f.db.schema}_jobs".subject_capability VALUES ($1,$2)`,[f.role,f.ids.buyer]);
    let authorizations=0;
    const cost={...f.definition,authorize:async()=>{authorizations++;if(authorizations===1)await executeGuarded(f.runtime,cleanupDefinition(f.base,f.ids.buyer),'intervening-cleanup',{value:1});}};
    await executeGuarded(f.runtime,cost,'drift-retry',{value:1});
    expect(authorizations).toBe(2);expect(f.reached()).toBe(1);
    expect((await f.a.query('SELECT count(*)::int n FROM "CostCorrection"')).rows[0].n).toBe(1);
    expect((await f.a.query('SELECT r.status,v.effective_cost_total_cents::text cost FROM "Reservation" r JOIN "ReservationRevision" v ON v.id=r.current_revision_id WHERE r.id=$1',[f.ids.reservation])).rows[0]).toEqual({status:'CANCELLED',cost:'200'});
    expect((await f.a.query('SELECT r.status,v.effective_cost_total_cents::text cost FROM "Reservation" r JOIN "ReservationRevision" v ON v.id=r.current_revision_id WHERE r.id=$1',[f.other.reservation])).rows[0]).toEqual({status:'PENDING',cost:'500'});
  }finally{await f.close();}
});

test('cost AUTH/READY/effect/receipt/seal savepoints keep scope and locks transactional',async()=>{
  const f=await fixture(250);try {
    const d={...f.definition,authorize:async(tx:Tx)=>{
      await tx.$executeRawUnsafe('SAVEPOINT auth');await tx.$queryRawUnsafe('SELECT prepare_write_v1()::text');await tx.$executeRawUnsafe('ROLLBACK TO auth');
      await f.b.query('BEGIN');
      await expect(f.b.query('SELECT version FROM "StockVersion" WHERE user_id=$1 AND variant_id=$2 FOR UPDATE NOWAIT',[f.ids.seller,f.ids.variant])).resolves.toBeDefined();await f.b.query('ROLLBACK');
    },mutate:async(tx:Tx,id:string)=>{
      await tx.$executeRawUnsafe('SAVEPOINT ready');await f.definition.mutate(tx,id);await tx.$executeRawUnsafe('ROLLBACK TO ready');
      return f.definition.mutate(tx,id);
    },project:async(tx:Tx,accepted:{resource_id:string})=>{
      await tx.$executeRawUnsafe('SAVEPOINT receipt');await tx.$queryRawUnsafe('SELECT seal_write_v1($1::uuid)::text',accepted.resource_id);
      await tx.$executeRawUnsafe('SAVEPOINT sealed');
      await expect(tx.$executeRawUnsafe('UPDATE "StockVersion" SET version=version+1 WHERE user_id=$1::uuid AND variant_id=$2::uuid',f.ids.seller,f.ids.variant)).rejects.toThrow('mutation admission denied');
      await tx.$executeRawUnsafe('ROLLBACK TO sealed');await tx.$executeRawUnsafe('ROLLBACK TO receipt');
      return {updated:true};
    }};
    await executeGuarded(f.runtime,d,'savepoints',{value:1});expect(f.reached()).toBe(2);
    expect((await f.a.query('SELECT count(*)::int n FROM "CostCorrection"')).rows[0].n).toBe(1);
    expect((await f.a.query('SELECT cost_version FROM "Lot"')).rows).toEqual([{cost_version:1}]);
  }finally{await f.b.query('ROLLBACK');await f.close();}
});

test('actual cost COMMIT ACK loss recovers current authorized truth without another correction or successor',async()=>{
  const proxy=await commitAckProxy(process.env.TEST_DATABASE_URL!);const f=await fixture(250,proxy.url);
  try {
    const d={...f.definition,mutate:async(tx:Tx,id:string)=>{const effect=await f.definition.mutate(tx,id);proxy.arm(false);return effect;}};
    const first=await executeGuarded(f.runtime,d,'cost-ack',{value:1});expect(proxy.dropped()).toBe(1);
    const recovery=await executeGuarded(f.runtime,{...d,validateNew:async()=>{throw new Error('stale-preview');}},'cost-ack',{value:1});
    expect(recovery.receipt_id).toBe(first.receipt_id);expect(f.reached()).toBe(1);
    expect((await f.a.query('SELECT count(*)::int n FROM "CostCorrection"')).rows[0].n).toBe(1);
    expect((await f.a.query('SELECT count(*)::int n FROM "ReservationRevision"')).rows[0].n).toBe(4);
  }finally{await f.close();await proxy.close();}
});
