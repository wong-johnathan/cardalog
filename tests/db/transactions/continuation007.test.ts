import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { runtimeFixture } from "./runtime-fixture";
import { completeDefinition } from "./completion-definition";
import { completionFixture } from "../schema/completion-fixture";
import { executeGuarded } from "../../../src/server/transactions/kernel";
import { provisionJobOwner } from "../../../prisma/provision-job-owner";
import type { Tx } from "../../../src/server/transactions/locks";

// COORD-CR-01/02: promoted from coordinator-reproduction/adversarial.test.ts
// (062d9e8 review). Core reached/rejection assertions are retained and expanded.
it.each([[0,0,0],[5,5,5],[5,4,4],[5,7,7],[5,6,5]])("seal rejects initial=%i final=%i receipt=%i", async (initial, final, result) => {
  const f = await runtimeFixture();
  try {
    // Isolated migrator seed adjustment, never a runtime bypass.
    await f.db.c.query('ALTER TABLE "Reservation" DISABLE TRIGGER guard_admit');
    await f.db.c.query('UPDATE "Reservation" SET version=$1',[initial]);
    await f.db.c.query('ALTER TABLE "Reservation" ENABLE TRIGGER guard_admit');
    let reached=false;
    const d={...completeDefinition(f),mutate:async(tx:Tx,id:string)=>{
      await completionFixture({query:async(sql,params)=>{
        if(sql.includes("SET status='COMPLETED'")){sql=sql.replace('version=1',`version=${final}`);reached=true;}
        return tx.$executeRawUnsafe(sql,...params);
      }},f.ids,undefined,id);
      await tx.$executeRawUnsafe('UPDATE "StockVersion" SET version=version+1');
      await tx.$executeRawUnsafe('INSERT INTO "Outbox" VALUES ($1::uuid,\'Completed\',\'{}\',\'Reservation\',$2::uuid,0,\'PENDING\',0)',id,f.ids.reservation);
      return {resource_kind:'Reservation',resource_id:f.ids.reservation,result_version:result,outcome:'COMPLETED'};
    }};
    await expect(executeGuarded(f.runtime,d,'version-proof',{value:0})).rejects.toMatchObject({meta:{driverAdapterError:{cause:{originalCode:'23514'}}}});
    expect(reached).toBe(true);
    expect((await f.db.c.query('SELECT status,version FROM "Reservation"')).rows).toEqual([{status:'PENDING',version:initial}]);
    expect((await f.db.c.query('SELECT count(*)::int n FROM "Transfer"')).rows[0].n).toBe(0);
  } finally {await f.close();}
});

it('nonzero version advances exactly once; same-key recovery does not advance again',async()=>{
  const f=await runtimeFixture();try {
    await f.db.c.query('ALTER TABLE "Reservation" DISABLE TRIGGER guard_admit');
    await f.db.c.query('UPDATE "Reservation" SET version=5');
    await f.db.c.query('ALTER TABLE "Reservation" ENABLE TRIGGER guard_admit');
    const base=completeDefinition(f);
    const d={...base,mutate:async(tx:Tx,id:string)=>{
      await completionFixture({query:(sql,params)=>tx.$executeRawUnsafe(sql.replace('version=1','version=6'),...params)},f.ids,undefined,id);
      await tx.$executeRawUnsafe('UPDATE "StockVersion" SET version=version+1');
      await tx.$executeRawUnsafe('INSERT INTO "Outbox" VALUES ($1::uuid,\'Completed\',\'{}\',\'Reservation\',$2::uuid,0,\'PENDING\',0)',id,f.ids.reservation);
      return {resource_kind:'Reservation',resource_id:f.ids.reservation,result_version:6,outcome:'COMPLETED'};
    }};
    const r=await executeGuarded(f.runtime,d,'nonzero-positive',{value:0});
    expect((await executeGuarded(f.runtime,d,'nonzero-positive',{value:0})).receipt_id).toBe(r.receipt_id);
    expect((await f.db.c.query('SELECT version FROM "Reservation"')).rows).toEqual([{version:6}]);
  }finally{await f.close();}
});

it('private job EXECUTE drift fails startup without pretending rollback revokes it',async()=>{
  const f=await runtimeFixture();try {
    const helper=`"${f.db.schema}_jobs".lease_v1(text,text,text,uuid,bigint,integer)`;
    const call=`SELECT * FROM "${f.db.schema}_jobs".lease_v1($1,'auto-transfer',$2,NULL,NULL,60)`;
    await expect(f.a.query(call,[null,f.ids.reservation])).rejects.toMatchObject({code:'42501'});
    const c=(await f.a.query('SELECT * FROM claim_job_v1($1,$2,1)',['auto-transfer',f.ids.reservation])).rows[0];
    await f.a.query('SELECT pg_sleep(GREATEST(0,extract(epoch FROM lease_until-clock_timestamp()))+0.02) FROM "WorkerJob" WHERE id=$1',[c.job_id]);
    await f.db.c.query(`GRANT USAGE ON SCHEMA "${f.db.schema}_jobs" TO "${f.role}"`);
    await f.db.c.query(`GRANT EXECUTE ON FUNCTION ${helper} TO "${f.role}"`);
    await expect(provisionJobOwner(f.db.c,f.db.schema,f.jobOwner,f.guard)).rejects.toThrow('JOB_FUNCTION_DRIFT');
    expect((await f.db.c.query('SELECT has_function_privilege($1,$2,\'EXECUTE\') ok',[f.role,helper])).rows[0].ok).toBe(true);
    for(const action of [null,'UNKNOWN','renew','Renew']) await expect(f.a.query(call,[action,f.ids.reservation])).rejects.toMatchObject({code:'42501'});
    await f.db.c.query(`REVOKE EXECUTE ON FUNCTION ${helper} FROM "${f.role}"`);
    await provisionJobOwner(f.db.c,f.db.schema,f.jobOwner,f.guard);
    await expect(f.a.query(call,[null,f.ids.reservation])).rejects.toMatchObject({code:'42501'});
    const next=(await f.a.query('SELECT * FROM takeover_job_v1($1,$2,60)',['auto-transfer',f.ids.reservation])).rows[0];
    expect(next.fence).toBe('2');expect(next.run_id).not.toBe(c.run_id);
    for(const [run,fence] of [[null,null],[c.run_id,c.fence],[randomUUID(),next.fence]]) await expect(f.a.query('SELECT * FROM renew_job_v1($1,$2,$3,$4,60)',['auto-transfer',f.ids.reservation,run,fence])).rejects.toMatchObject({code:'42501'});
    await expect(f.a.query('SELECT * FROM takeover_job_v1($1,$2,60)',['auto-transfer',f.ids.reservation])).rejects.toMatchObject({code:'42501'});
    expect((await f.a.query('SELECT * FROM renew_job_v1($1,$2,$3,$4,60)',['auto-transfer',f.ids.reservation,next.run_id,next.fence])).rows[0].fence).toBe('2');
  }finally{await f.close();}
});
