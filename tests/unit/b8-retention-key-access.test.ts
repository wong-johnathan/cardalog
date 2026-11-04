import { expect,test,vi } from 'vitest';
import { RetentionService } from '../../src/server/lifecycle/retention';
import { requireCurrentDeadline,type SubjectKeyDeadlineBackend,type DeadlineAttestation } from '../../src/server/lifecycle/key-deadline';
import type { RetentionEnvelopeBackend } from '../../src/server/lifecycle/envelope';
vi.mock('server-only',()=>({}));
// NON-SECURITY: controlled clocks, synthetic bytes and fake authenticated state.
// These tests prove wrapper decisions, NOT real encryption/service/key release.
const subject='00000000-0000-4000-8000-000000000001';
const id='00000000-0000-4000-8000-000000000002';
const before='2026-11-04T00:00:00.123455Z',cutoff='2026-11-04T00:00:00.123456Z';
const evidence={subject_id:subject,opaque_evidence_id:id,key_ref:'NON_SECURITY_TEST_DOUBLE',purge_at:cutoff,ciphertext:'01'};
function fixture() {
 let time=before;
 const key:SubjectKeyDeadlineBackend={evidence:'NON_SECURITY_TEST_DOUBLE',readiness:async()=>true,schedule:vi.fn(),
  current:vi.fn(async(subject_id,nonce):Promise<DeadlineAttestation>=>({subject_id,nonce,key_ref:evidence.key_ref,purge_at:cutoff,authority:'NON-SECURITY',observed_at:time,status:'SCHEDULED_IRREVERSIBLE',signed_attestation:'NON-SECURITY'})),verify:async()=>true};
 const bytes=new Uint8Array([7]);
 const envelope:RetentionEnvelopeBackend={evidence:'NON_SECURITY_TEST_DOUBLE',readiness:async()=>true,seal:vi.fn(),open:vi.fn(async()=>bytes),verifyInventory:async()=>true};
 const repository:{readCiphertext:()=>Promise<typeof evidence>}={readCiphertext:vi.fn(async()=>({...evidence}))};
 const options={allowNonSecurity:true,now:()=>time};
 return {key,envelope,repository,options,bytes,setTime:(value:string)=>{time=value;}};
}
test('G02-K01/K02/K07 pre-cutoff positive, equality and later replay deny without new decrypt',async()=>{
 const f=fixture();const service=new RetentionService(f.repository,f.key,f.envelope,f.options);
 expect(await service.read(subject,id)).toEqual(new Uint8Array([7]));
 for(const at of [cutoff,'2026-11-04T00:00:00.123457Z']) {
  f.setTime(at);await expect(service.read(subject,id)).rejects.toThrow('RETAINED_READ_DENIED');
 }
 expect(f.envelope.open).toHaveBeenCalledTimes(1);
});
test('G02-K03/K07 clock rollback across authority wait fails closed before decrypt',async()=>{
 const f=fixture();f.key.verify=async()=>{f.setTime('2026-11-04T00:00:00.123454Z');return true;};
 // Authenticate a timestamp older than both observations so freshness alone is insufficient.
 f.key.current=async(subject_id,nonce)=>({subject_id,nonce,key_ref:evidence.key_ref,purge_at:cutoff,authority:'NON-SECURITY',observed_at:'2026-11-04T00:00:00.123453Z',status:'SCHEDULED_IRREVERSIBLE',signed_attestation:'NON-SECURITY'});
 await expect(new RetentionService(f.repository,f.key,f.envelope,f.options).read(subject,id)).rejects.toThrow('RETAINED_READ_DENIED');
 expect(f.envelope.open).not.toHaveBeenCalled();
});
test('G02-K07 no caller clock override on an externally labelled backend',async()=>{
 const f=fixture();const key={...f.key,evidence:'EXTERNAL_VERIFIED' as const};
 await expect(requireCurrentDeadline(key,evidence,f.options)).rejects.toThrow('INVALID_AUTHORITY_CLOCK');
 expect(key.current).not.toHaveBeenCalled();
});
test('G02-K07 evidence binding is immutable across authority waits and foreign result denies',async()=>{
 const f=fixture();const row={...evidence};f.repository.readCiphertext=async()=>row;
 f.key.verify=async()=>{row.purge_at='2099-01-01T00:00:00.000000Z';row.key_ref='foreign';return true;};
 await new RetentionService(f.repository,f.key,f.envelope,f.options).read(subject,id);
 expect(f.envelope.open).toHaveBeenCalledWith(evidence,1);
 const foreign=fixture();foreign.repository.readCiphertext=async()=>({...evidence,opaque_evidence_id:subject});
 await expect(new RetentionService(foreign.repository,foreign.key,foreign.envelope,foreign.options).read(subject,id)).rejects.toThrow('RETAINED_READ_DENIED');
 expect(foreign.envelope.open).not.toHaveBeenCalled();
});
test('G02-K03 waits crossing cutoff and lost/uncertain decrypt deny, wipe bytes, redact errors',async()=>{
 const f=fixture();f.envelope.open=vi.fn(async()=>{f.setTime(cutoff);return f.bytes;});
 await expect(new RetentionService(f.repository,f.key,f.envelope,f.options).read(subject,id)).rejects.toThrow('RETAINED_READ_DENIED');
 expect(f.bytes).toEqual(new Uint8Array([0]));
 const fault=fixture();fault.envelope.open=async()=>{throw new Error('private backend payload');};
 await expect(new RetentionService(fault.repository,fault.key,fault.envelope,fault.options).read(subject,id)).rejects.toThrow('RETAINED_READ_DENIED');
});
test('G02-K03 authority verification crossing cutoff cannot start decrypt; retry uses a fresh challenge',async()=>{
 const f=fixture();const nonces:string[]=[];
 const current=f.key.current;
 f.key.current=async(s,nonce)=>{nonces.push(nonce);return current(s,nonce);};
 const service=new RetentionService(f.repository,f.key,f.envelope,f.options);
 await service.read(subject,id);await service.read(subject,id);
 expect(new Set(nonces).size).toBe(4);
 f.key.verify=async()=>{f.setTime(cutoff);return true;};
 await expect(service.read(subject,id)).rejects.toThrow('RETAINED_READ_DENIED');
 expect(f.envelope.open).toHaveBeenCalledTimes(2);
});
test('G02-K07 clock outage and substituted bindings fail without decrypt; key_ref is not permission',async()=>{
 for(const change of [{subject_id:id},{key_ref:'foreign'},{purge_at:'2099-01-01T00:00:00.000000Z'},{nonce:'old-permit'},{observed_at:'invalid'}]) {
  const f=fixture();const current=f.key.current;f.key.current=async(s,nonce)=>({...await current(s,nonce),...change});
  await expect(new RetentionService(f.repository,f.key,f.envelope,f.options).read(subject,id)).rejects.toThrow();
  expect(f.envelope.open).not.toHaveBeenCalled();
 }
 const f=fixture();f.setTime('unknown-clock');
 await expect(new RetentionService(f.repository,f.key,f.envelope,f.options).read(subject,id)).rejects.toThrow('RETAINED_READ_DENIED');
 expect(f.envelope.open).not.toHaveBeenCalled();
});
test('G02-K07 a cutoff observed during decrypt cannot be rewound on retry',async()=>{
 const f=fixture();const service=new RetentionService(f.repository,f.key,f.envelope,f.options);
 f.envelope.open=vi.fn(async()=>{f.setTime(cutoff);return f.bytes;});
 await expect(service.read(subject,id)).rejects.toThrow('RETAINED_READ_DENIED');
 f.setTime(before);
 await expect(service.read(subject,id)).rejects.toThrow('RETAINED_READ_DENIED');
 expect(f.envelope.open).toHaveBeenCalledTimes(1);
});
test.each((['NON_SECURITY_TEST_DOUBLE','EXTERNAL_VERIFIED'] as const).flatMap(label=>['key readiness','envelope readiness','repository','current','verify','open'].map(source=>({label,source}))))('G02-K07 redacts $source failure ($label label is NON-SECURITY)',async({label,source})=>{
  const f=fixture();const secret='private dependency payload: '+source;
  const fail=async():Promise<never>=>{throw new Error(secret);};
  const row={...evidence,purge_at:'2099-01-01T00:00:00.000000Z'};
  const key:SubjectKeyDeadlineBackend={...f.key,evidence:label,current:async(s,nonce)=>({subject_id:s,nonce,key_ref:row.key_ref,purge_at:row.purge_at,authority:'NON-SECURITY labelled double',observed_at:new Date().toISOString(),status:'SCHEDULED_IRREVERSIBLE',signed_attestation:'NON-SECURITY'})};
  const envelope={...f.envelope,evidence:label};
  const repository={readCiphertext:async()=>row};
  if(source==='key readiness') key.readiness=fail;
  if(source==='envelope readiness') envelope.readiness=fail;
  if(source==='repository') repository.readCiphertext=fail;
  if(source==='current') key.current=fail;
  if(source==='verify') key.verify=fail;
  if(source==='open') envelope.open=fail;
  // No fixture clock, including for EXTERNAL_VERIFIED-labelled fake resources.
  const service=new RetentionService(repository,key,envelope,{allowNonSecurity:true});
  await expect(service.read(subject,id),source).rejects.toThrow(source.endsWith('readiness')?/^RETENTION_AUTHORITY_UNAVAILABLE$/:/^RETAINED_READ_DENIED$/);
  if(source!=='open') expect(envelope.open,source).not.toHaveBeenCalled();
});
test.each(['current','verify'] as const)('G02-K03/K07 denied equality after %s wait persists across same-instance rewind and retry',async(source)=>{
 const f=fixture();const current=f.key.current,verify=f.key.verify;
 if(source==='current') f.key.current=async(s,nonce)=>{const assertion=await current(s,nonce);f.setTime(cutoff);return assertion;};
 else f.key.verify=async()=>{f.setTime(cutoff);return true;};
 const service=new RetentionService(f.repository,f.key,f.envelope,f.options);
 await expect(service.read(subject,id)).rejects.toThrow('RETAINED_READ_DENIED');
 f.key.current=current;f.key.verify=verify;f.setTime(before);
 await expect(service.read(subject,id)).rejects.toThrow('RETAINED_READ_DENIED');
 expect(f.envelope.open).not.toHaveBeenCalled();
});
test('G02-K07 failed authority wait also records current cutoff before denial',async()=>{
 const f=fixture();const current=f.key.current;
 f.key.current=async()=>{f.setTime(cutoff);throw new Error('private failed authority wait');};
 const service=new RetentionService(f.repository,f.key,f.envelope,f.options);
 await expect(service.read(subject,id)).rejects.toThrow(/^RETAINED_READ_DENIED$/);
 f.key.current=current;f.setTime(before);
 await expect(service.read(subject,id)).rejects.toThrow('RETAINED_READ_DENIED');
 expect(f.envelope.open).not.toHaveBeenCalled();
});
test('G02-K07 helper observation persists even if the completion sample has already rewound',async()=>{
 const f=fixture();let equalitySample=false;
 f.key.verify=async()=>{equalitySample=true;return true;};
 const options={...f.options,now:()=>{if(equalitySample){equalitySample=false;return cutoff;}return before;}};
 const service=new RetentionService(f.repository,f.key,f.envelope,options);
 await expect(service.read(subject,id)).rejects.toThrow('RETAINED_READ_DENIED');
 f.key.verify=async()=>true;
 await expect(service.read(subject,id)).rejects.toThrow('RETAINED_READ_DENIED');
 expect(f.envelope.open).not.toHaveBeenCalled();
});
