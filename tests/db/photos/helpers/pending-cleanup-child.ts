import pg from "pg";
import { PgRetentionRepository } from "../../../../src/server/lifecycle/projection";
import { runPhysicalCleanupBatch, type PhysicalCleanupBackend } from "../../../../src/worker/deletion/purge";
import type { PendingUploadCleanupBackend } from "../../../../src/worker/deletion/pending-cleanup";

const required=(name:string)=>{const value=process.env[name];if(!value)throw new Error(`MISSING_${name}`);return value;};
const control=required("CONTROL_URL"),stage=required("DEATH_STAGE");
const keys=JSON.parse(required("MAPPED_KEYS")) as string[];
required("MAPPING_GENERATION");
const pool=new pg.Pool({connectionString:required("RUNTIME_DATABASE_URL"),options:`-c search_path=${required("RUNTIME_SCHEMA")}`,max:1});
const repository=new PgRetentionRepository(pool);
const post=async(path:string,body:unknown={})=>{
 const response=await fetch(`${control}${path}`,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body)});
 if(!response.ok)throw new Error(`CONTROL_${response.status}`);
 return response.json() as Promise<Record<string,unknown>>;
};
const signal=(name:string)=>process.stdout.write(`STAGE:${name}\n`);
const hold=()=>new Promise<never>(()=>{});
const backend:PhysicalCleanupBackend&PendingUploadCleanupBackend={
 evidence:"NON_SECURITY_TEST_DOUBLE",readiness:async()=>true,
 remove:async()=>{throw new Error("LEGACY_REMOVE_MUST_NOT_RUN");},verify:async()=>false,
 closeWriters:async(job,nonce)=>{
  if(stage==="CLAIMED_BEFORE_CLOSURE"){signal(stage);return hold();}
  return await post("/closure",{job,nonce}) as never;
 },
 verifyWritersClosed:async(evidence,job,nonce)=>(await post("/verify-closure",{evidence,job,nonce})).verified===true,
 removePending:async(job,nonce,closure,reauthorize)=>{
  for(let index=0;index<keys.length;index++){
   await reauthorize();await post("/delete",{key:keys[index]});
   if(stage==="DURING_DELETE"&&index===0){signal(stage);await hold();}
  }
  return await post("/absence",{job,nonce,closure}) as never;
 },
 verifyCompleteAbsence:async(evidence,job,nonce,closure)=>{
  const verified=(await post("/verify-absence",{evidence,job,nonce,closure})).verified===true;
  if(verified&&stage==="AFTER_VERIFICATION_BEFORE_FINISH"){signal(stage);await hold();}
  return verified;
 },
};
try{
 const result=await runPhysicalCleanupBatch(repository,backend,1,{allowNonSecurity:true,now:()=>new Date().toISOString()});
 process.stdout.write(`RESULT:${JSON.stringify(result)}\n`);
}finally{await pool.end();}
