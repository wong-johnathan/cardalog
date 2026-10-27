import pg from 'pg';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { expect,test,vi } from 'vitest';
vi.mock('server-only',()=>({}));
import { executeGuarded,type GuardedDefinition } from '../../../src/server/transactions/kernel';
import type { Tx } from '../../../src/server/transactions/locks';
import { runtimeFixture } from './runtime-fixture';
import { completeDefinition } from './completion-definition';

type F=Awaited<ReturnType<typeof runtimeFixture>>;
type D=GuardedDefinition<{value:number},unknown>;
function deferred<T>(){let resolve!:(value:T)=>void;const promise=new Promise<T>(r=>{resolve=r;});return {promise,resolve};}

async function schedule(f:F,first:D,second:D){
  const observer=new pg.Client({connectionString:process.env.TEST_DATABASE_URL});await observer.connect();
  await observer.query(`SET search_path TO "${f.db.schema}"`);
  const start=performance.now(),events:unknown[]=[];
  const mark=(stage:string,data:unknown={})=>events.push({stage,ms:performance.now()-start,data});
  const pidA=deferred<number>(),pidB=deferred<number>(),ready=deferred<void>(),release=deferred<void>();
  const wrap=(d:D,pid:ReturnType<typeof deferred<number>>):D=>({...d,discover:async(tx,input)=>{
    const [row]=await tx.$queryRawUnsafe<{pid:number}[]>('SELECT pg_backend_pid() pid');pid.resolve(row!.pid);return d.discover(tx,input);
  }});
  const held={...wrap(first,pidA),validateNew:async(tx:Tx,input:{value:number})=>{await first.validateNew(tx,input);mark('A.READY');ready.resolve();await release.promise;}};
  const controlled=(await f.db.c.query('SELECT pg_backend_pid() pid')).rows[0].pid as number;
  const stages:[string,string,unknown[]][]=[
    ['users','SELECT id FROM "User" WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE',[[f.ids.seller,f.ids.buyer]]],
    ['advisory','SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[`${f.ids.seller}:${f.ids.variant}`]],
    ['stock','SELECT version FROM "StockVersion" WHERE user_id=$1 AND variant_id=$2 FOR UPDATE',[f.ids.seller,f.ids.variant]],
    ['listing','SELECT id FROM "Listing" WHERE id=$1 FOR UPDATE',[f.ids.listing]],
    ['reservation','SELECT id FROM "Reservation" WHERE id=$1 FOR UPDATE',[f.ids.reservation]],
    ['lot','SELECT id FROM "Lot" WHERE id=$1 FOR UPDATE',[f.ids.lot]],
  ];
  let a:Promise<unknown>|undefined,b:Promise<unknown>|undefined;
  const wait=async(pid:number,blocker:number,stage:string)=>{
    for(let n=0;n<100;n++){
      const state=(await observer.query('SELECT pid,wait_event_type,wait_event,pg_blocking_pids(pid) blockers FROM pg_stat_activity WHERE pid=$1',[pid])).rows;
      if(state[0]?.blockers.includes(blocker)){
        const locks=(await observer.query('SELECT locktype,mode,granted,relation::regclass::text relation FROM pg_locks WHERE pid=$1 ORDER BY locktype,mode',[pid])).rows;
        mark(stage,{state,locks});
        if(stage==='A.wait.stock')expect(locks.filter(l=>l.locktype==='advisory'&&l.granted)).toHaveLength(first.command==='CompleteFixture.v1'?3:2);
        return;
      }
      await delay(5);
    }
    throw new Error(`missing owned blocking stage ${stage}`);
  };
  try {
    // Reverse acquisition in the *controller only*: rollback releases one
    // controlled stage at a time while preserving the next conflict. Runtime
    // always executes the installed sorted forward order.
    await f.db.c.query('BEGIN');
    for(let i=stages.length-1;i>=0;i--){
      await f.db.c.query(`SAVEPOINT stage_${i}`);
      const result=await f.db.c.query(stages[i]![1],stages[i]![2]);expect(result.rowCount).toBeGreaterThan(0);
    }
    a=executeGuarded(f.runtime,held,'stage-A',{value:1}).then(value=>({value}),error=>({error}));
    const apid=await Promise.race([pidA.promise,a.then(r=>{throw new Error('A settled before PID',{cause:r});})]);
    for(let i=0;i<stages.length;i++){
      await wait(apid,controlled,`A.wait.${stages[i]![0]}`);
      // Each later row actually exists and remains owned by the controller,
      // not silently absent. The observed waiter cannot bypass this stage.
      for(let j=i+1;j<stages.length;j++)if(j!==1)expect((await f.db.c.query(stages[j]![1].replace('FOR UPDATE','FOR UPDATE NOWAIT'),stages[j]![2])).rowCount).toBeGreaterThan(0);
      await f.db.c.query(`ROLLBACK TO stage_${i}`);
    }
    await f.db.c.query('ROLLBACK');
    await Promise.race([ready.promise,a.then(r=>{throw new Error('A failed before READY',{cause:r});})]);
    for(const user of [f.ids.seller,f.ids.buyer]){
      await observer.query('BEGIN');
      await expect(observer.query('SELECT id FROM "User" WHERE id=$1 FOR UPDATE NOWAIT',[user])).rejects.toMatchObject({code:'55P03'});
      await observer.query('ROLLBACK');
    }
    for(const owner of first.command==='CompleteFixture.v1'?[f.ids.seller,f.ids.buyer]:[f.ids.seller]){
      await observer.query('BEGIN');
      await expect(observer.query('SELECT version FROM "StockVersion" WHERE user_id=$1 AND variant_id=$2 FOR UPDATE NOWAIT',[owner,f.ids.variant])).rejects.toMatchObject({code:'55P03'});
      await observer.query('ROLLBACK');
    }
    // Nonempty independent probes: the other variant's existing seller stock,
    // Listing/Reservation/Lot and third buyer are not acquired by A. Unlike
    // the controller's retained conflicts these locks use another transaction.
    await observer.query('BEGIN');
    for(const table of ['Listing','Reservation','Lot'])expect((await observer.query(`SELECT id FROM "${table}" WHERE id=$1 FOR UPDATE NOWAIT`,[table==='Listing'?f.extraIds!.listing:table==='Reservation'?f.extraIds!.reservation:f.extraIds!.lot])).rowCount).toBe(1);
    expect((await observer.query('SELECT version FROM "StockVersion" WHERE user_id=$1 AND variant_id=$2 FOR UPDATE NOWAIT',[f.ids.seller,f.extraIds!.variant])).rowCount).toBe(1);
    expect((await observer.query('SELECT id FROM "User" WHERE id=$1 FOR UPDATE NOWAIT',[f.extraIds!.buyer])).rowCount).toBe(1);
    await observer.query('ROLLBACK');
    mark('A.READY.expectedUsersStocks.unrelatedNOWAIT');
    // Real existing FK parents are inventoried, including deferred cyclic
    // parents created by this transaction; KEY SHARE itself is expected.
    mark('installed.FK.parents',(await observer.query(`SELECT conrelid::regclass::text child,confrelid::regclass::text parent,conname,condeferrable FROM pg_constraint WHERE contype='f' AND connamespace=$1::regnamespace ORDER BY conname`,[f.db.schema])).rows);
    const unrelatedProbe=async()=>{
      await observer.query('BEGIN');
      for(const table of ['Listing','Reservation','Lot'])expect((await observer.query(`SELECT id FROM "${table}" WHERE id=$1 FOR UPDATE NOWAIT`,[table==='Listing'?f.unrelatedIds!.listing:table==='Reservation'?f.unrelatedIds!.reservation:f.unrelatedIds!.lot])).rowCount).toBe(1);
      expect((await observer.query('SELECT version FROM "StockVersion" WHERE user_id=$1 AND variant_id=$2 FOR UPDATE NOWAIT',[f.ids.seller,f.unrelatedIds!.variant])).rowCount).toBe(1);
      await observer.query('ROLLBACK');
    };
    await unrelatedProbe();
    // Controlled *conflicting* existing parents remain held through both
    // actual DML/seal/COMMIT paths. Any undeclared late User/stock/resource
    // acquisition would block here, rather than pass a vacuous no-row probe.
    await f.db.c.query('BEGIN');
    for(const table of ['Listing','Reservation','Lot'])expect((await f.db.c.query(`SELECT id FROM "${table}" WHERE id=$1 FOR UPDATE NOWAIT`,[table==='Listing'?f.unrelatedIds!.listing:table==='Reservation'?f.unrelatedIds!.reservation:f.unrelatedIds!.lot])).rowCount).toBe(1);
    expect((await f.db.c.query('SELECT id FROM "User" WHERE id=$1 FOR UPDATE NOWAIT',[f.unrelatedIds!.buyer])).rowCount).toBe(1);
    expect((await f.db.c.query('SELECT version FROM "StockVersion" WHERE user_id=$1 AND variant_id=$2 FOR UPDATE NOWAIT',[f.ids.seller,f.unrelatedIds!.variant])).rowCount).toBe(1);
    mark('controlled.unplanned.parents.held.through.DML.seal');
    b=executeGuarded(f.runtime,{...wrap(second,pidB),validateNew:async(tx,input)=>{await second.validateNew(tx,input);mark('B.READY');}},'stage-B',{value:1}).then(value=>({value}),error=>({error}));
    const bpid=await Promise.race([pidB.promise,b.then(r=>{throw new Error('B settled before PID',{cause:r});})]);
    await wait(bpid,apid,'B.wait.sortedUser');
    // B has not reached delivery or stock advisory acquisition while blocked
    // at its complete sorted User set. Uncommitted context rows are NOT used
    // as an observer visibility oracle.
    expect((await observer.query("SELECT count(*)::int n FROM pg_locks WHERE pid=$1 AND locktype='advisory'",[bpid])).rows[0].n).toBe(0);
    mark('release.A');release.resolve();
    const results=await Promise.all([a,b]);
    for(const result of results)expect(result).toHaveProperty('value');
    mark('both.COMMIT');
    await f.db.c.query('ROLLBACK');
    // No surviving transaction locks on either owned backend after COMMIT.
    expect((await observer.query("SELECT count(*)::int n FROM pg_locks WHERE pid=ANY($1::int[]) AND (locktype='advisory' OR locktype='transactionid')",[[apid,bpid]])).rows[0].n).toBe(0);
    expect((await observer.query(`SELECT phase FROM "${f.db.schema}_guard".context WHERE backend=ANY($1::int[])`,[[apid,bpid]])).rows).toEqual([{phase:'SEALED'},{phase:'SEALED'}]);
    expect((await observer.query('SELECT quantity,version FROM "Lot" WHERE id=$1',[f.unrelatedIds!.lot])).rows).toEqual([{quantity:5,version:0}]);
    expect((await observer.query('SELECT quantity,version FROM "Listing" WHERE id=$1',[f.unrelatedIds!.listing])).rows).toEqual([{quantity:0,version:0}]);
    expect((await observer.query('SELECT status,version FROM "Reservation" WHERE id=$1',[f.unrelatedIds!.reservation])).rows).toEqual([{status:'PENDING',version:0}]);
    expect((await observer.query('SELECT version FROM "StockVersion" WHERE variant_id=$1',[f.unrelatedIds!.variant])).rows).toEqual([{version:0},{version:0}]);
    return results;
  }finally{
    release.resolve();await f.db.c.query('ROLLBACK');await Promise.all([a,b]);await observer.end();
    console.info('DB acquisition stages',JSON.stringify(events));
  }
}

test('DB-owned COMPLETE shared seller different variants and buyers acquires stages then commits both terminal bundles',async()=>{
  const f=await runtimeFixture({sharedSellerFixture:true});
  try{
    const other=f.extraIds!;
    const d1=completeDefinition(f),d2=completeDefinition({...f,ids:other});
    await schedule(f,d1,d2);
    for(const ids of [f.ids,other]){
      expect((await f.a.query('SELECT status,version FROM "Reservation" WHERE id=$1',[ids.reservation])).rows).toEqual([{status:'COMPLETED',version:1}]);
      expect((await f.a.query('SELECT user_id,version FROM "StockVersion" WHERE variant_id=$1 ORDER BY user_id',[ids.variant])).rows).toEqual([ids.seller,ids.buyer].sort().map(user_id=>({user_id,version:1})));
      expect((await f.a.query('SELECT quantity FROM "Lot" WHERE id=$1',[ids.lot])).rows).toEqual([{quantity:3}]);
      expect((await f.a.query('SELECT user_id,quantity,unit_cost_cents::text cost FROM "Lot" WHERE source_tx_id IN (SELECT id FROM "Transfer" WHERE reservation_id=$1)',[ids.reservation])).rows).toEqual([{user_id:ids.buyer,quantity:2,cost:'150'}]);
      for(const table of ['Transfer','LedgerEntry'])expect((await f.a.query(`SELECT count(*)::int n FROM "${table}" WHERE reservation_id=$1`,[ids.reservation])).rows[0].n).toBe(1);
    }
    for(const table of ['SaleAllocation','Outbox'])expect((await f.a.query(`SELECT count(*)::int n FROM "${table}"`)).rows[0].n).toBe(2);
    expect((await f.a.query('SELECT count(DISTINCT id)::int n FROM "MutationReceipt" WHERE command=\'CompleteFixture.v1\'')).rows[0].n).toBe(2);
  }finally{await f.close();}
});

function deal(f:F,buyer:string,expectedQuantity:number){
  const reservation=randomUUID(),revision=randomUUID(),allocation=randomUUID();
  const definition={...f.definition,command:'DealFixture.v1',
    discover:async()=>({kind:'DEAL' as const,seller:f.ids.seller,buyer,variant:f.ids.variant,listing_ids:[f.ids.listing],reservation_ids:[reservation],lot_ids:[f.ids.lot],new_revision_id:revision}),
    validateNew:async(tx:Tx)=>{const [r]=await tx.$queryRawUnsafe<{quantity:number;version:number}[]>('SELECT quantity,version FROM "Listing" WHERE id=$1::uuid',f.ids.listing);expect(r).toEqual({quantity:expectedQuantity,version:2-expectedQuantity});},
    mutate:async(tx:Tx,receipt:string)=>{
      await tx.$executeRawUnsafe('UPDATE "Listing" SET quantity=quantity-1,version=version+1 WHERE id=$1::uuid',f.ids.listing);
      await tx.$executeRawUnsafe(`INSERT INTO "Reservation"(id,listing_id,buyer_id,seller_id,variant_id,condition,quantity,agreed_unit_price_cents,status,sold_at,due_at,original_revision_id,current_revision_id,created_receipt_id) VALUES($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,'NM',1,150,'PENDING',now(),now()+interval '720 hours',$6::uuid,$6::uuid,$7::uuid)`,reservation,f.ids.listing,buyer,f.ids.seller,f.ids.variant,revision,receipt);
      await tx.$executeRawUnsafe(`INSERT INTO "ReservationRevision"(id,reservation_id,revision_no,quantity,agreed_unit_price_cents,effective_cost_total_cents,recorded_quantity,defaulted_quantity,actor_id,cause) VALUES($1::uuid,$2::uuid,1,1,150,100,1,0,$3::uuid,'RESERVE')`,revision,reservation,f.ids.seller);
      await tx.$executeRawUnsafe(`INSERT INTO "ReservationAllocation" SELECT $1::uuid,$2::uuid,$3::uuid,id,user_id,variant_id,condition,1,1,unit_cost_cents,cost_provenance,coalesce(unit_cost_cents,0),unit_cost_cents IS NULL,cost_version,version FROM "Lot" WHERE id=$4::uuid`,allocation,reservation,revision,f.ids.lot);
      await tx.$executeRawUnsafe('UPDATE "StockVersion" SET version=version+1 WHERE user_id=$1::uuid AND variant_id=$2::uuid',f.ids.seller,f.ids.variant);
      await tx.$executeRawUnsafe(`INSERT INTO "Outbox" VALUES($1::uuid,'Reserved','{}','Reservation',$2::uuid,0,'PENDING',0)`,receipt,reservation);
      return {resource_kind:'Reservation',resource_id:reservation,result_version:0,outcome:'ACCEPTED'};
    },project:async()=>({reservation})};
  return {definition,reservation,revision,allocation,buyer};
}

test('DB-owned DEAL shared seller variant different buyers revalidates remaining offered stock after User wait',async()=>{
  const f=await runtimeFixture({sharedSellerFixture:true});
  try{
    await f.db.c.query('ALTER TABLE "Listing" DISABLE TRIGGER guard_admit');
    await f.db.c.query('UPDATE "Listing" SET quantity=2 WHERE id=$1',[f.ids.listing]);
    await f.db.c.query('ALTER TABLE "Listing" ENABLE TRIGGER guard_admit');
    await f.db.c.query(`INSERT INTO "${f.db.schema}_guard".command VALUES($1,'DealFixture.v1','DEAL',1)`,[f.role]);
    await f.db.c.query(`GRANT INSERT ON "Reservation","ReservationRevision","ReservationAllocation" TO "${f.role}"`);
    const a=deal(f,f.ids.buyer,2),b=deal(f,f.extraIds!.buyer,1);
    await schedule(f,a.definition,b.definition);
    for(const d of [a,b]){
      expect((await f.a.query('SELECT buyer_id,original_revision_id,current_revision_id,status,version FROM "Reservation" WHERE id=$1',[d.reservation])).rows).toEqual([{buyer_id:d.buyer,original_revision_id:d.revision,current_revision_id:d.revision,status:'PENDING',version:0}]);
      expect((await f.a.query('SELECT reservation_id,revision_id,lot_id,quantity FROM "ReservationAllocation" WHERE id=$1',[d.allocation])).rows).toEqual([{reservation_id:d.reservation,revision_id:d.revision,lot_id:f.ids.lot,quantity:1}]);
    }
    expect((await f.a.query('SELECT quantity,version FROM "Listing" WHERE id=$1',[f.ids.listing])).rows).toEqual([{quantity:0,version:2}]);
    expect((await f.a.query('SELECT version FROM "StockVersion" WHERE user_id=$1 AND variant_id=$2',[f.ids.seller,f.ids.variant])).rows).toEqual([{version:2}]);
    expect((await f.a.query('SELECT quantity FROM "Lot" WHERE id=$1',[f.ids.lot])).rows).toEqual([{quantity:5}]);
    expect((await f.a.query('SELECT count(*)::int n FROM "MutationReceipt" WHERE command=\'DealFixture.v1\'')).rows[0].n).toBe(2);
    expect((await f.a.query('SELECT count(*)::int n FROM "Outbox"')).rows[0].n).toBe(2);
    expect((await f.a.query('SELECT quantity,version FROM "Lot" WHERE id=$1',[f.extraIds!.lot])).rows).toEqual([{quantity:5,version:0}]);
    expect((await f.a.query('SELECT count(*)::int n FROM "Reservation" WHERE status=\'PROCESSING\'')).rows[0].n).toBe(0);
  }finally{await f.close();}
});
