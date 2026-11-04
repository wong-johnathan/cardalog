import {expect,test,vi} from 'vitest';
import {RetentionService} from '../../src/server/lifecycle/retention';
import type {SubjectKeyDeadlineBackend} from '../../src/server/lifecycle/key-deadline';
import type {RetentionEnvelopeBackend} from '../../src/server/lifecycle/envelope';
vi.mock('server-only',()=>({}));
// NON-SECURITY synthetic plaintext/providers, INCLUDING EXTERNAL_VERIFIED labels.
// These prove wrapper behavior, not encryption, real service identity or erasure.
const before='2026-11-04T00:00:00.123455Z',cutoff='2026-11-04T00:00:00.123456Z';
class PrivateWipeBytes extends Uint8Array {
 override fill(value:number):this {void value;throw new Error('SYNTHETIC_PRIVATE_WIPE_PAYLOAD');}
}
function backendBytes(mode:'subclass'|'detached'):Uint8Array {
 const bytes=mode==='subclass'?new PrivateWipeBytes([17,19]):new Uint8Array([17,19]);
 if(mode==='detached')structuredClone(bytes.buffer,{transfer:[bytes.buffer]});
 return bytes;
}
function fixture(purge_at=cutoff,label:'NON_SECURITY_TEST_DOUBLE'|'EXTERNAL_VERIFIED'='NON_SECURITY_TEST_DOUBLE') {
 let time=before;
 const row={subject_id:'s',opaque_evidence_id:'e',key_ref:'NON-SECURITY',purge_at,ciphertext:'01'};
 const key:SubjectKeyDeadlineBackend={evidence:label,readiness:async()=>true,schedule:vi.fn(),
  current:async(subject_id,nonce)=>({subject_id,nonce,key_ref:row.key_ref,purge_at,authority:'NON-SECURITY',observed_at:time,status:'SCHEDULED_IRREVERSIBLE',signed_attestation:'NON-SECURITY'}),verify:async()=>true};
 const envelope:RetentionEnvelopeBackend={evidence:label,readiness:async()=>true,seal:vi.fn(),open:vi.fn(),verifyInventory:async()=>true};
 return {key,envelope,repository:{readCiphertext:async()=>row},options:{allowNonSecurity:true,now:()=>time},setTime:(at:string)=>{time=at;}};
}
test.each((['subclass','detached'] as const).flatMap(mode=>[cutoff,'2026-11-04T00:00:00.123457Z'].flatMap(at=>(['open','post-open authority'] as const).map(stage=>({mode,at,stage})))))(
 'G02-K03 fixed denial despite $mode bytes at $at during $stage',async({mode,at,stage})=>{
 const f=fixture();const bytes=backendBytes(mode);let verifies=0;
 f.envelope.open=vi.fn(async()=>{if(stage==='open')f.setTime(at);return bytes;});
 f.key.verify=async()=>{if(++verifies===2)f.setTime(at);return true;};
 const service=new RetentionService(f.repository,f.key,f.envelope,f.options);
 await expect(service.read('s','e')).rejects.toThrow(/^RETAINED_READ_DENIED$/);
 f.key.verify=async()=>true;
 f.setTime(before);
 await expect(service.read('s','e')).rejects.toThrow(/^RETAINED_READ_DENIED$/);
 if(stage==='open')expect(f.envelope.open).toHaveBeenCalledTimes(1);
 if(mode==='subclass')expect(Array.from(bytes)).toEqual([0,0]);
});
test.each((['NON_SECURITY_TEST_DOUBLE','EXTERNAL_VERIFIED'] as const).flatMap(label=>(['subclass','detached'] as const).flatMap(mode=>(['cutoff','authority rejection'] as const).map(denial=>({label,mode,denial})))))(
 'G02-K03 real local clock $denial redaction with $mode ($label is a fake label)',async({label,mode,denial})=>{
 // No fake timers or AuthorityOptions.now. Budget preflight generously, then
 // wait across the real cutoff only after open starts, not before admission.
 const f=fixture(new Date(Date.now()+5_000).toISOString(),label);
 const bytes=backendBytes(mode);let verifies=0;
 const current=f.key.current;
 f.key.current=async(s,nonce)=>{f.setTime(new Date().toISOString());return current(s,nonce);};
 f.key.verify=async()=>++verifies===1;
 f.envelope.open=vi.fn(async()=>{
  const deadline=Date.parse((await f.repository.readCiphertext()).purge_at);
  if(denial==='cutoff')await new Promise(resolve=>setTimeout(resolve,Math.max(0,deadline-Date.now()+1)));
  return bytes;
 });
 const service=new RetentionService(f.repository,f.key,f.envelope,label==='EXTERNAL_VERIFIED'?{}:{allowNonSecurity:true});
 await expect(service.read('s','e')).rejects.toThrow(/^RETAINED_READ_DENIED$/);
 expect(f.envelope.open).toHaveBeenCalledTimes(1);
 if(mode==='subclass')expect(Array.from(bytes)).toEqual([0,0]);
},10_000);
test('G02-K07 returns an owned native copy, bypassing backend fill and later mutations',async()=>{
 const f=fixture();const bytes=new PrivateWipeBytes([17,19]);let verifies=0;
 f.envelope.open=vi.fn(async()=>bytes);
 f.key.verify=async()=>{if(++verifies===2){expect(Array.from(bytes)).toEqual([0,0]);bytes[0]=99;}return true;};
 const result=await new RetentionService(f.repository,f.key,f.envelope,f.options).read('s','e');
 expect(Object.getPrototypeOf(result)).toBe(Uint8Array.prototype);
 expect(result).not.toBe(bytes);
 expect(result.buffer).not.toBe(bytes.buffer);
 expect(result).toEqual(new Uint8Array([17,19]));
 bytes[1]=99;expect(result).toEqual(new Uint8Array([17,19]));
});
