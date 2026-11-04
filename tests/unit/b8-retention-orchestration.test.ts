import { expect, test, vi } from 'vitest';
import { requireCurrentDeadline, requireRetentionLaunch, deadlineMicros } from '../../src/server/lifecycle/key-deadline';
import { RetentionService, RetentionFinalizationAuthority } from '../../src/server/lifecycle/retention';
import { unavailableRetentionEnvelopeBackend } from '../../src/server/lifecycle/envelope';
import { RestoreService } from '../../src/server/lifecycle/restore';
import type { DeadlineAttestation, SubjectKeyDeadlineBackend } from '../../src/server/lifecycle/key-deadline';
vi.mock('server-only',()=>({}));
// All injected authorities in this file are NON-SECURITY orchestration doubles.
const subject='00000000-0000-4000-8000-000000000001';
const now='2026-10-30T00:00:00.123455Z',cutoff='2026-10-30T00:00:00.123456Z';
function backend(change:Partial<DeadlineAttestation>={}) {
 const b:SubjectKeyDeadlineBackend={evidence:'NON_SECURITY_TEST_DOUBLE',readiness:async()=>true,
  schedule:vi.fn(async()=>{throw new Error('unused');}),
  current:vi.fn(async(s:string,nonce:string):Promise<DeadlineAttestation>=>({authority:'NON-SECURITY',subject_id:s,key_ref:'test-key',purge_at:cutoff,status:'SCHEDULED_IRREVERSIBLE',observed_at:now,nonce,signed_attestation:'NON-SECURITY',...change})),verify:vi.fn(async()=>true)};
 return b;
}
const expected={subject_id:subject,key_ref:'test-key',purge_at:cutoff};
test('default launch, finalization, envelope and restore deny; doubles cannot pass launch',async()=>{
 await expect(requireRetentionLaunch()).rejects.toThrow('UNAVAILABLE');
 await expect(requireRetentionLaunch(backend())).rejects.toThrow('UNAVAILABLE');
 await expect(new RetentionFinalizationAuthority().prepare({subject_id:subject,event_id:subject,effective_deleted_at:now,purge_at:cutoff,key_refs:['test-key'],reconciliation_digest:'test'})).rejects.toThrow('UNAVAILABLE');
 await expect(unavailableRetentionEnvelopeBackend.seal(subject,subject,1,new Uint8Array([1]))).rejects.toThrow('UNAVAILABLE');
 await expect(new RestoreService({} as never).step(subject,1)).rejects.toThrow('UNAVAILABLE');
});
test('microsecond deadline parsing does not round equality or accept normalized invalid dates',()=>{
 expect(deadlineMicros(cutoff)-deadlineMicros(now)).toBe(1n);
 for(const value of ['2026-02-30T00:00:00.000000Z','2026-10-30','invalid','2026-10-30T00:00:00.1234567Z']) expect(()=>deadlineMicros(value)).toThrow('INVALID_AUTHORITY_TIME');
});
test('fresh nonce-bound current attestation binds subject, key, exact deadline and signature',async()=>{
 const b=backend();await requireCurrentDeadline(b,expected,{now:()=>now,allowNonSecurity:true});
 expect(b.verify).toHaveBeenCalledOnce();
 const changes:Partial<DeadlineAttestation>[]=[{subject_id:'foreign'},{key_ref:'foreign'},{purge_at:'2026-10-30T00:00:00.123457Z'},{nonce:'replay'},{observed_at:'2026-10-29T00:00:00.000000Z'},{observed_at:'2026-10-31T00:00:00.000000Z'},{signed_attestation:''},{status:'DESTROYED'}];
 for(const change of changes) await expect(requireCurrentDeadline(backend(change),expected,{now:()=>now,allowNonSecurity:true})).rejects.toThrow();
 const bad=backend();bad.verify=async()=>false;
 await expect(requireCurrentDeadline(bad,expected,{now:()=>now,allowNonSecurity:true})).rejects.toThrow();
 await expect(requireCurrentDeadline(b,expected,{now:()=>cutoff,allowNonSecurity:true})).rejects.toThrow('RETAINED_READ_DENIED');
 await expect(requireCurrentDeadline(b,expected,{now:()=>now})).rejects.toThrow('UNAVAILABLE');
});
test('malformed authenticator results and empty key references never count as verification',async()=>{
 const malformed=backend();malformed.verify=async()=>('yes' as never);
 await expect(requireCurrentDeadline(malformed,expected,{now:()=>now,allowNonSecurity:true})).rejects.toThrow('INVALID_DEADLINE_ATTESTATION');
 await expect(requireCurrentDeadline(backend({key_ref:''}),{...expected,key_ref:''},{now:()=>now,allowNonSecurity:true})).rejects.toThrow('INVALID_DEADLINE_ATTESTATION');
});
test('read checks authority before and after decrypt and wipes plaintext when cutoff crosses',async()=>{
 const readCiphertext=vi.fn(async()=>({...expected,opaque_evidence_id:subject,ciphertext:'01'}));
 let clock=now;
 const plaintext=new Uint8Array([7]);const open=vi.fn(async()=>{clock=cutoff;return plaintext;});
 const envelope={evidence:'NON_SECURITY_TEST_DOUBLE' as const,readiness:async()=>true,seal:vi.fn(),open,verifyInventory:async()=>true};
 const b=backend();
 const service=new RetentionService({readCiphertext} as never,b,envelope,{now:()=>clock,allowNonSecurity:true});
 await expect(service.read(subject,subject)).rejects.toThrow('RETAINED_READ_DENIED');
 expect(open).toHaveBeenCalledOnce();expect(plaintext).toEqual(new Uint8Array([0]));
 const denied=new RetentionService({readCiphertext} as never);
 readCiphertext.mockClear();await expect(denied.read(subject,subject)).rejects.toThrow(/^RETENTION_AUTHORITY_UNAVAILABLE$/);expect(readCiphertext).not.toHaveBeenCalled();
});
