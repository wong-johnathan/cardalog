import { expect,it,vi } from 'vitest';
vi.mock('server-only',()=>({}));
import { runtimeFixture } from './runtime-fixture';
import { completeDefinition } from './completion-definition';
import { completionFixture } from '../schema/completion-fixture';
import { executeGuarded } from '../../../src/server/transactions/kernel';
import type { Tx } from '../../../src/server/transactions/locks';

it('private NULL-action regression reaches expired helper under deliberately committed drift, independently of startup rejection',async()=>{
 const f=await runtimeFixture();try {
  const c=(await f.a.query('SELECT * FROM claim_job_v1($1,$2,1)',['auto-transfer',f.ids.reservation])).rows[0];
  await f.a.query('SELECT pg_sleep(GREATEST(0,extract(epoch FROM lease_until-clock_timestamp()))+0.02) FROM "WorkerJob" WHERE id=$1',[c.job_id]);
  await f.db.c.query(`GRANT USAGE ON SCHEMA "${f.db.schema}_jobs" TO "${f.role}"`);
  await f.db.c.query(`GRANT EXECUTE ON FUNCTION "${f.db.schema}_jobs".lease_v1(text,text,text,uuid,bigint,integer) TO "${f.role}"`);
  // Adversarial only: no provisioner/startup is invoked to short-circuit the
  // action assertion; this is NOT a supported provisioning mode.
  await expect(f.a.query(`SELECT * FROM "${f.db.schema}_jobs".lease_v1(NULL,'auto-transfer',$1,NULL,NULL,60)`,[f.ids.reservation])).rejects.toMatchObject({code:'42501'});
 }finally{await f.close();}
});
it('terminal version proof cannot be satisfied by compensating an earlier PROCESSING version jump',async()=>{
 const f=await runtimeFixture();let reached=false;try {
  const d={...completeDefinition(f),mutate:async(tx:Tx,id:string)=>{
   await completionFixture({query:async(sql,params)=>{
    if(sql.includes("SET status='PROCESSING'")){reached=true;sql=sql.replace("SET status='PROCESSING'","SET status='PROCESSING',version=2");}
    return tx.$executeRawUnsafe(sql,...params);
   }},f.ids,undefined,id);
   await tx.$executeRawUnsafe('UPDATE "StockVersion" SET version=version+1');
   await tx.$executeRawUnsafe('INSERT INTO "Outbox" VALUES ($1::uuid,\'Completed\',\'{}\',\'Reservation\',$2::uuid,0,\'PENDING\',0)',id,f.ids.reservation);
   return {resource_kind:'Reservation',resource_id:f.ids.reservation,result_version:1,outcome:'COMPLETED'};
  }};
  await expect(executeGuarded(f.runtime,d,'compensated-version',{value:0})).rejects.toMatchObject({meta:{driverAdapterError:{cause:{originalCode:'42501'}}}});
  expect(reached).toBe(true);
  expect((await f.db.c.query('SELECT status,version FROM "Reservation"')).rows).toEqual([{status:'PENDING',version:0}]);
 }finally{await f.close();}
});
