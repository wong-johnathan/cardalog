import { randomUUID } from "node:crypto";
import { spawn, type ChildProcessByStdio } from "node:child_process";
import { createServer, type IncomingMessage } from "node:http";
import { AddressInfo } from "node:net";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { expect, test, vi } from "vitest";
import { PgRetentionRepository } from "../../../src/server/lifecycle/projection";
import { runPhysicalCleanupBatch, type PhysicalCleanupBackend } from "../../../src/worker/deletion/purge";
import type { PendingUploadCleanupBackend } from "../../../src/worker/deletion/pending-cleanup";
import { jpeg, photosFixture } from "./fixture";

vi.mock("server-only",()=>({}));
type Stage="CLAIMED_BEFORE_CLOSURE"|"DURING_DELETE"|"AFTER_VERIFICATION_BEFORE_FINISH";
type ControlInput={nonce:string;key:string;job:{id:string;kind:string};evidence:{closed_at:string;observed_at:string;proof:string};closure:{closed_at:string}};
const body=async(req:IncomingMessage)=>{const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));return JSON.parse(Buffer.concat(chunks).toString("utf8")) as ControlInput;};
type OwnedChild=ChildProcessByStdio<null,Readable,Readable>;
const waitForStage=(child:OwnedChild,stage:Stage)=>new Promise<void>((resolve,reject)=>{
 let output="";const timer=setTimeout(()=>reject(new Error(`CHILD_STAGE_TIMEOUT:${output}`)),20_000);
 child.stdout.on("data",chunk=>{output+=String(chunk);if(output.includes(`STAGE:${stage}`)){clearTimeout(timer);resolve();}});
 child.stderr.on("data",chunk=>{output+=String(chunk);});
 child.once("exit",code=>{if(!output.includes(`STAGE:${stage}`)){clearTimeout(timer);reject(new Error(`CHILD_EXIT_${code}:${output}`));}});
});
const stopChild=async(child:OwnedChild)=>{
 if(child.exitCode!==null||child.signalCode!==null)return;
 const exited=new Promise<void>(resolve=>child.once("exit",()=>resolve()));child.kill("SIGKILL");await exited;
};

test.each<Stage>(["CLAIMED_BEFORE_CLOSURE","DURING_DELETE","AFTER_VERIFICATION_BEFORE_FINISH"])("marked cleanup recovers at a higher fence after owned child death: %s",async(stage)=>{
 const queueId=randomUUID(),handle=randomUUID(),receiptId=randomUUID(),generation="synthetic-map-v1";
 const keys=[`staging/${handle}`,`final/${handle}`,`legacy/${handle}`],unrelated=`unrelated/${randomUUID()}`;
 const f=await photosFixture({seed:async(client)=>{
  await client.query(`INSERT INTO "PhysicalCleanupQueue"(id,kind,opaque_ref,cutoff,state,next_attempt,fence,attempts)
   VALUES($1,'OBJECT',$2,clock_timestamp()-interval '1 hour','PENDING',clock_timestamp()-interval '1 second',0,0)`,[queueId,handle]);
  await client.query(`INSERT INTO "PhysicalCleanupPendingUploadBarrier"(queue_id,receipt_id,not_before,verification_contract)
   VALUES($1,$2,clock_timestamp()-interval '1 second','PENDING_UPLOAD_WRITERS_CLOSED_V1')`,[queueId,receiptId]);
 }});
 let child:OwnedChild|undefined;let server:ReturnType<typeof createServer>|undefined;
 const closureObservations:string[]=[];
 try{
  await f.db.c.query(`INSERT INTO "${f.db.schema}_guard".command VALUES($1,'RetentionSweep.v1','SUBJECT_EFFECT',1)`,[f.role]);
  await f.db.c.query(`GRANT EXECUTE ON FUNCTION retention_claim_cleanup_v1(integer),retention_finish_cleanup_v1(uuid,uuid,bigint,boolean,text) TO "${f.role}"`);
  for(const key of [...keys,unrelated])f.store.seedObject(key,Buffer.from(jpeg(10)));
  f.store.operationLedger.mapGeneration(handle,generation,keys);
  server=createServer(async(req,res)=>{
   try{
    const input=await body(req);const path=new URL(req.url??"/","http://control").pathname;
    let result:Record<string,unknown>={};
    if(path==="/closure"){
     const evidence=f.store.operationLedger.closeGeneration(handle,generation,input.nonce);closureObservations.push(evidence.closed_at);
     result={id:input.job.id,opaque_ref:handle,generation,nonce:input.nonce,closed_at:evidence.closed_at,contract:"WRITERS_CLOSED",proof:evidence.proof};
    }else if(path==="/verify-closure"){
     const evidence=input.evidence;result={verified:f.store.operationLedger.verifyClosure(handle,generation,input.nonce,evidence.closed_at,evidence.proof)};
    }else if(path==="/delete"){
     const response=await fetch(`${f.store.endpoint}/${f.s3.bucket}/${input.key}`,{method:"DELETE"});result={deleted:response.status===204};
    }else if(path==="/absence"){
     const evidence=f.store.operationLedger.completeAbsence(handle,generation,input.nonce,input.closure.closed_at);
     result={id:input.job.id,kind:input.job.kind,opaque_ref:handle,generation,nonce:input.nonce,deleted:true,observed_at:evidence.observed_at,contract:"COMPLETE_ABSENCE",proof:evidence.proof};
    }else if(path==="/verify-absence"){
     const evidence=input.evidence;result={verified:f.store.operationLedger.verifyAbsence(handle,generation,input.nonce,input.closure.closed_at,evidence.observed_at,evidence.proof)};
    }else throw new Error("UNKNOWN_CONTROL_PATH");
    res.writeHead(200,{"content-type":"application/json"});res.end(JSON.stringify(result));
   }catch(error){res.writeHead(500);res.end(String(error));}
  });
  await new Promise<void>(resolve=>server!.listen(0,"127.0.0.1",resolve));
  const control=`http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const spawned=spawn(join(process.cwd(),"node_modules/.bin/tsx"),[join(process.cwd(),"tests/db/photos/helpers/pending-cleanup-child.ts")],{
   cwd:process.cwd(),env:{...process.env,NODE_OPTIONS:`${process.env.NODE_OPTIONS??""} --conditions=react-server`.trim(),CONTROL_URL:control,DEATH_STAGE:stage,
    MAPPED_KEYS:JSON.stringify(keys),MAPPING_GENERATION:generation,RUNTIME_DATABASE_URL:f.runtimeConnectionString,RUNTIME_SCHEMA:f.db.schema},stdio:["ignore","pipe","pipe"]
  });child=spawned;
  await waitForStage(spawned,stage);
  const old=(await f.db.c.query<{id:string;run_id:string;fence:string;kind:string;opaque_ref:string;attempts:number}>(`SELECT id,run_id,fence::text,kind,opaque_ref,attempts FROM "PhysicalCleanupQueue" WHERE id=$1`,[queueId])).rows[0]!;
  expect(old).toMatchObject({run_id:expect.any(String),fence:"1",attempts:1});
  await stopChild(spawned);child=undefined;
  const remainingKeys=f.store.keys().filter(key=>keys.includes(key));
  expect(remainingKeys.length).toBe(stage==="DURING_DELETE"?2:stage==="AFTER_VERIFICATION_BEFORE_FINISH"?0:3);
  await f.db.c.query(`SELECT pg_sleep(greatest(0,extract(epoch FROM (lease_until-clock_timestamp())))+0.05) FROM "PhysicalCleanupQueue" WHERE id=$1`,[queueId]);
  const repository=new PgRetentionRepository(f.pool);let recoveredFence="",deleteAuthorizations=0,oldAuthorizeError="",oldFinishError="";
  const backend:PhysicalCleanupBackend&PendingUploadCleanupBackend={evidence:"NON_SECURITY_TEST_DOUBLE",readiness:async()=>true,
   remove:async()=>{throw new Error("LEGACY_REMOVE_MUST_NOT_RUN");},verify:async()=>false,
   closeWriters:async(job,nonce)=>{recoveredFence=job.fence;
    try{await repository.authorizeObjectCleanupV2(old);}catch(error){oldAuthorizeError=error instanceof Error?error.message:String(error);}
    try{await repository.finishPendingUploadCleanup(old);}catch(error){oldFinishError=error instanceof Error?error.message:String(error);}
    const evidence=f.store.operationLedger.closeGeneration(handle,generation,nonce);closureObservations.push(evidence.closed_at);return{id:job.id,opaque_ref:handle,generation,nonce,closed_at:evidence.closed_at,contract:"WRITERS_CLOSED",proof:evidence.proof};},
   verifyWritersClosed:async(evidence,_job,nonce)=>f.store.operationLedger.verifyClosure(handle,generation,nonce,evidence.closed_at,evidence.proof),
   removePending:async(job,nonce,closure,reauthorize)=>{for(const key of keys){await reauthorize();deleteAuthorizations++;await fetch(`${f.store.endpoint}/${f.s3.bucket}/${key}`,{method:"DELETE"});}
    const evidence=f.store.operationLedger.completeAbsence(handle,generation,nonce,closure.closed_at);return{id:job.id,kind:job.kind,opaque_ref:handle,generation,nonce,deleted:true,observed_at:evidence.observed_at,contract:"COMPLETE_ABSENCE",proof:evidence.proof};},
   verifyCompleteAbsence:async(evidence,_job,nonce,closure)=>f.store.operationLedger.verifyAbsence(handle,generation,nonce,closure.closed_at,evidence.observed_at,evidence.proof)};
  expect(await runPhysicalCleanupBatch(repository,backend,1,{allowNonSecurity:true,now:()=>new Date().toISOString()})).toMatchObject({claimed:1,completed:1,failed:0});
  expect(BigInt(recoveredFence)).toBeGreaterThan(BigInt(old.fence));expect(deleteAuthorizations).toBe(3);
  expect(oldAuthorizeError).toContain("OBJECT_CLEANUP_NOT_AUTHORIZED");expect(oldFinishError).toContain("STALE_CLEANUP_FENCE");
  expect(f.store.keys()).toEqual([unrelated]);
  expect((await f.db.c.query(`SELECT q.state,q.attempts,q.fence::text,count(e.queue_id)::int evidence FROM "PhysicalCleanupQueue" q
   LEFT JOIN "PhysicalCleanupObjectFinishEvidence" e ON e.queue_id=q.id WHERE q.id=$1 GROUP BY q.id`,[queueId])).rows)
   .toEqual([{state:"DONE",attempts:2,fence:recoveredFence,evidence:1}]);
  if(stage==="AFTER_VERIFICATION_BEFORE_FINISH")expect(new Date(closureObservations.at(-1)!).getTime()).toBeGreaterThan(new Date(closureObservations[0]!).getTime());
 }finally{
  if(child)await stopChild(child);if(server)await new Promise<void>(resolve=>server!.close(()=>resolve()));await f.close();
 }
},300_000);
