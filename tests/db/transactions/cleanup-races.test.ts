import { setTimeout as delay } from "node:timers/promises";
import { expect, test, vi } from "vitest";
vi.mock('server-only',()=>({}));
import { executeGuarded } from "../../../src/server/transactions/kernel";
import { runtimeFixture } from "./runtime-fixture";
import { cleanupDefinition } from "./cleanup-definition";
import { completeDefinition } from "./completion-definition";

test.each(['seller','buyer'] as const)('disabled-%s cleanup versus confirm observes actual waiting, rejects confirmation before callback and leaves one cancellation',async(direction)=>{
  const f=await runtimeFixture();
  let release!:()=>void;
  const held=new Promise<void>(r=>{release=r;});
  let first:Promise<unknown>|undefined,second:Promise<unknown>|undefined;
  try {
    const disabled=f.ids[direction];
    await f.db.c.query('ALTER TABLE "User" DISABLE TRIGGER guard_admit');
    await f.db.c.query('UPDATE "User" SET disabled_at=now() WHERE id=$1',[disabled]);
    await f.db.c.query('ALTER TABLE "User" ENABLE TRIGGER guard_admit');
    await f.db.c.query(`INSERT INTO "${f.db.schema}_guard".command VALUES ($1,'CleanupFixture.v1','DISABLE_CLEANUP',1)`,[f.role]);
    await f.db.c.query(`INSERT INTO "${f.db.schema}_jobs".subject_capability VALUES ($1,$2)`,[f.role,disabled]);
    let reached!:()=>void,foundPid!:(pid:number)=>void;
    const ready=new Promise<void>(r=>{reached=r;});
    const pidReady=new Promise<number>(r=>{foundPid=r;});
    let cleanupReached=0,confirmReached=0;
    const cleanup=cleanupDefinition(f,disabled),confirm=completeDefinition(f);
    first=executeGuarded(f.runtime,{...cleanup,validateNew:async()=>{cleanupReached++;reached();await held;}},'cleanup-race',{value:1}).then(value=>({value}),error=>({error}));
    await Promise.race([ready,first.then(()=>{throw new Error('cleanup did not reach READY');})]);
    second=executeGuarded(f.runtime,{...confirm,discover:async(tx)=>{const [p]=await tx.$queryRawUnsafe<{pid:number}[]>('SELECT pg_backend_pid() pid');foundPid(p!.pid);return confirm.discover();},mutate:async(tx,id)=>{confirmReached++;return confirm.mutate(tx,id);}},'confirm-race',{value:1}).then(value=>({value}),error=>({error}));
    const pid=await pidReady;
    let blocked=false;
    for(let n=0;n<100;n++){blocked=(await f.db.c.query('SELECT cardinality(pg_blocking_pids($1))>0 blocked',[pid])).rows[0].blocked;if(blocked)break;await delay(10);}
    expect(blocked).toBe(true); release();
    expect(await first).toHaveProperty('value'); expect(await second).toHaveProperty('error');
    expect(cleanupReached).toBe(1);expect(confirmReached).toBe(0);
    expect((await f.a.query('SELECT status,version FROM "Reservation"')).rows).toEqual([{status:'CANCELLED',version:1}]);
    for(const table of ['Transfer','SaleAllocation','LedgerEntry']) expect((await f.a.query(`SELECT count(*)::int n FROM "${table}"`)).rows[0].n).toBe(0);
    expect((await f.a.query('SELECT count(*)::int n FROM "MutationReceipt" WHERE command IN (\'CleanupFixture.v1\',\'CompleteFixture.v1\')')).rows[0].n).toBe(1);
  } finally {release();await first;await second;await f.close();}
});
