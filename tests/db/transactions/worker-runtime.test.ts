import { expect, it, vi } from "vitest";
import { setTimeout as delay } from "node:timers/promises";
import type { PrismaClient } from "../../../src/server/generated/prisma/client";
import type { Tx } from "../../../src/server/transactions/locks";
vi.mock("server-only", () => ({}));
import { runtimeFixture } from "./runtime-fixture";
import { completeDefinition } from "./completion-definition";
import { executeGuarded } from "../../../src/server/transactions/kernel";
import { provisionJobOwner } from "../../../prisma/provision-job-owner";
function latch() {let resolve!:()=>void; const promise=new Promise<void>(r=>{resolve=r;});return {resolve,promise};}

it("job-only claim and renew use exact mapping and forbid later domain entry in the same transaction",async()=>{
  const f=await runtimeFixture();
  try {
    await f.a.query("BEGIN");
    const claim=await f.a.query('SELECT * FROM claim_job_v1($1,$2,$3)',["auto-transfer",f.ids.reservation,30]);
    expect(claim.rows[0].fence).toBe("1");
    await expect(f.a.query('SELECT enter_auth_v1($1,$2,$3,$2,$4,$5,$6,$7)',["Fixture.v1",f.ids.seller,f.session,f.ids.variant,"job-mixing","e".repeat(64),f.ids.receipt])).rejects.toMatchObject({code:"42501"});
    await f.a.query("ROLLBACK");
    expect((await f.db.c.query('SELECT count(*)::int n FROM "WorkerJob"')).rows[0].n).toBe(0);
  } finally {await f.a.query("ROLLBACK");await f.close();}
});

it("worker COMPLETE commits under persisted held fence, not callback attestation",async()=>{
  const f=await runtimeFixture();
  try {
    const claim=(await f.a.query('SELECT * FROM claim_job_v1($1,$2,60)',["auto-transfer",f.ids.reservation])).rows[0];
    const d={...completeDefinition(f),command:"AutoFixture.v1",identity:{kind:"WORKER" as const,service_name:"auto-transfer.v1" as const,job:{id:claim.job_id,run_id:claim.run_id,fence:claim.fence},checkCapability:async()=>{}}};
    const first=await executeGuarded(f.runtime,d,"worker",{value:0});
    expect(first.current).toEqual({status:"COMPLETED"});
    expect((await executeGuarded(f.runtime,d,"worker",{value:0})).receipt_id).toBe(first.receipt_id);
    await expect(executeGuarded(f.runtime,{...d,identity:{...d.identity,job:{...d.identity.job,fence:"0"}}},"worker",{value:0})).rejects.toThrow("FORBIDDEN");
    expect((await f.db.c.query('SELECT count(*)::int n FROM "Transfer"')).rows[0].n).toBe(1);
  } finally {await f.close();}
});

it("sealed running worker holds job fence through COMMIT: expired-lease takeover waits, checkpoint and effects commit atomically",async()=>{
  const f=await runtimeFixture();
  const sealed=latch(),release=latch();
  let effect:Promise<unknown>|undefined;
  let takeover:Promise<unknown>|undefined;
  try {
    const claim=(await f.a.query('SELECT * FROM claim_job_v1($1,$2,2)',["auto-transfer",f.ids.reservation])).rows[0];
    const base=completeDefinition(f);
    const d={...base,command:"AutoFixture.v1",identity:{kind:"WORKER" as const,service_name:"auto-transfer.v1" as const,job:{id:claim.job_id,run_id:claim.run_id,fence:claim.fence},checkCapability:async()=>{}},
      mutate:async(tx:Tx,id:string)=>{
        const result=await base.mutate(tx,id);
        await tx.$executeRawUnsafe('UPDATE "WorkerJob" SET cursor=\'done\',accepted_count=accepted_count+1 WHERE id=$1::uuid',claim.job_id);
        return result;
      }};
    const db={$transaction:((callback:(tx:Tx)=>Promise<unknown>,options:{maxWait?:number;timeout?:number;isolationLevel?:"ReadCommitted"})=>f.runtime.$transaction(async tx=>{
      const result=await callback(tx); sealed.resolve(); await release.promise; return result;
    },options)) as PrismaClient["$transaction"]};
    effect=executeGuarded(db as PrismaClient,d,"held-worker",{value:0});
    await Promise.race([sealed.promise,effect.then(()=>{throw new Error("effect escaped barrier");})]);
    await f.a.query('SELECT pg_sleep(GREATEST(0,extract(epoch FROM lease_until-clock_timestamp()))+0.02) FROM "WorkerJob" WHERE id=$1',[claim.job_id]);
    const pid=(await f.b.query('SELECT pg_backend_pid() pid')).rows[0].pid;
    takeover=f.b.query('SELECT * FROM takeover_job_v1($1,$2,60)',["auto-transfer",f.ids.reservation]);
    let blocked=false;
    for(let n=0;n<100;n++) {
      blocked=(await f.db.c.query('SELECT cardinality(pg_blocking_pids($1))>0 blocked',[pid])).rows[0].blocked;
      if(blocked) break; await delay(10);
    }
    expect(blocked).toBe(true);
    expect((await f.db.c.query('SELECT fence::text,cursor,accepted_count FROM "WorkerJob"')).rows).toEqual([{fence:"1",cursor:null,accepted_count:0}]);
    release.resolve(); await effect; await takeover;
    expect((await f.db.c.query('SELECT fence::text,cursor,accepted_count FROM "WorkerJob"')).rows).toEqual([{fence:"2",cursor:"done",accepted_count:1}]);
    expect((await f.db.c.query('SELECT count(*)::int n FROM "Transfer"')).rows[0].n).toBe(1);
    await expect(executeGuarded(f.runtime,d,"held-worker",{value:0})).rejects.toThrow("FORBIDDEN");
  } finally {release.resolve();await Promise.allSettled([effect,takeover]);await f.close();}
});

it("expiry before finalization rolls back terminal effect, checkpoint, receipt and outbox",async()=>{
  const f=await runtimeFixture();
  try {
    const claim=(await f.a.query('SELECT * FROM claim_job_v1($1,$2,1)',["auto-transfer",f.ids.reservation])).rows[0];
    const base=completeDefinition(f);
    const d={...base,command:"AutoFixture.v1",identity:{kind:"WORKER" as const,service_name:"auto-transfer.v1" as const,job:{id:claim.job_id,run_id:claim.run_id,fence:claim.fence},checkCapability:async()=>{}},
      mutate:async(tx:Tx,id:string)=>{
        const result=await base.mutate(tx,id);
        await tx.$executeRawUnsafe('UPDATE "WorkerJob" SET cursor=\'done\',accepted_count=accepted_count+1 WHERE id=$1::uuid',claim.job_id);
        await tx.$queryRawUnsafe('SELECT pg_sleep(GREATEST(0,extract(epoch FROM lease_until-clock_timestamp()))+0.02)::text FROM "WorkerJob" WHERE id=$1::uuid',claim.job_id);
        return result;
      }};
    await expect(executeGuarded(f.runtime,d,"expired-worker",{value:0})).rejects.toThrow("FORBIDDEN");
    expect((await f.db.c.query('SELECT cursor,accepted_count FROM "WorkerJob"')).rows).toEqual([{cursor:null,accepted_count:0}]);
    expect((await f.db.c.query('SELECT status FROM "Reservation"')).rows).toEqual([{status:"PENDING"}]);
    for(const table of ["Transfer","SaleAllocation","LedgerEntry","Outbox"]) expect((await f.db.c.query(`SELECT count(*)::int n FROM "${table}"`)).rows[0].n).toBe(0);
    expect((await f.db.c.query('SELECT count(*)::int n FROM "MutationReceipt" WHERE client_key=\'expired-worker\'')).rows[0].n).toBe(0);
  } finally {await f.close();}
});

it("closed claim race/renew and exact job-owner privileges reject raw checkpoint, stale renewal and private helper escape",async()=>{
  const f=await runtimeFixture();
  try {
    const args=["auto-transfer",f.ids.reservation];
    const results=await Promise.allSettled([f.a.query('SELECT * FROM claim_job_v1($1,$2,60)',args),f.b.query('SELECT * FROM claim_job_v1($1,$2,60)',args)]);
    expect(results.filter(r=>r.status==='fulfilled')).toHaveLength(1);
    expect(results.filter(r=>r.status==='rejected')).toHaveLength(1);
    const claim=(await f.a.query('SELECT id job_id,run_id,fence::text FROM "WorkerJob"')).rows[0];
    const renewed=(await f.a.query('SELECT * FROM renew_job_v1($1,$2,$3,$4,60)',[...args,claim.run_id,claim.fence])).rows[0];
    expect(renewed).toEqual(claim);
    await expect(f.a.query('SELECT * FROM renew_job_v1($1,$2,$3,0,60)',[...args,claim.run_id])).rejects.toMatchObject({code:"42501"});
    await expect(f.a.query('SELECT * FROM takeover_job_v1($1,$2,60)',args)).rejects.toMatchObject({code:"42501"});
    await expect(f.a.query('SELECT * FROM claim_job_v1($1,$2,60)',["auto-transfer","unknown-partition"])).rejects.toMatchObject({code:"42501"});
    await expect(f.a.query('UPDATE "WorkerJob" SET cursor=\'forged\',accepted_count=accepted_count+1')).rejects.toMatchObject({code:"42501"});
    for(const sql of [`SET ROLE "${f.jobOwner}"`,`SELECT * FROM "${f.db.schema}_jobs".capability`,`SELECT "${f.db.schema}_jobs".lease_v1('CLAIM','auto-transfer','x',NULL,NULL,60)`,`SELECT seal_domain_v1('${f.ids.receipt}')`,`SELECT enter_owner_v1('Fixture.v1','${f.ids.seller}','${f.session}','${f.ids.seller}','${f.ids.variant}','escape','${"e".repeat(64)}','${f.ids.receipt}')`]) await expect(f.a.query(sql)).rejects.toMatchObject({code:"42501"});
    await provisionJobOwner(f.db.c,f.db.schema,f.jobOwner,f.guard);
    await f.db.c.query(`GRANT SELECT(email_norm) ON "User" TO "${f.jobOwner}"`);
    await expect(provisionJobOwner(f.db.c,f.db.schema,f.jobOwner,f.guard)).rejects.toThrow("JOB_COLUMN_DRIFT");
  } finally {await f.close();}
});

it("all job lease entries enforce actual RC and unknown worker service remains denied",async()=>{
  const f=await runtimeFixture();
  try {
    for(const isolation of ['READ UNCOMMITTED','REPEATABLE READ','SERIALIZABLE']) {
      await f.a.query(`BEGIN ISOLATION LEVEL ${isolation}`);await f.a.query('SELECT 1');
      await expect(f.a.query('SELECT * FROM claim_job_v1($1,$2,60)',["auto-transfer",f.ids.reservation])).rejects.toMatchObject({code:"0A000"});
      await f.a.query('ROLLBACK');
    }
    const claim=(await f.a.query('SELECT * FROM claim_job_v1($1,$2,60)',["auto-transfer",f.ids.reservation])).rows[0];
    const d={...completeDefinition(f),command:"AutoFixture.v1",identity:{kind:"WORKER" as const,service_name:"ingestion.v1" as const,job:{id:claim.job_id,run_id:claim.run_id,fence:claim.fence},checkCapability:async()=>{}}};
    await expect(executeGuarded(f.runtime,d,"unknown-worker",{value:0})).rejects.toThrow("FORBIDDEN");
    expect((await f.db.c.query('SELECT count(*)::int n FROM "Transfer"')).rows[0].n).toBe(0);
  } finally {await f.a.query('ROLLBACK');await f.close();}
});
