import { expect,test,vi } from 'vitest';
import { reconcileRetentionInventory, RetentionFinalizationAuthority, type RetentionJournalBackend } from '../../src/server/lifecycle/retention';
import { runRetentionJournalBatch } from '../../src/worker/deletion/retention';
import { runPhysicalCleanupBatch,runRetentionPurgeBatch } from '../../src/worker/deletion/purge';
import type { SubjectKeyDeadlineBackend } from '../../src/server/lifecycle/key-deadline';
vi.mock('server-only',()=>({}));
// NON-SECURITY doubles: no signing, encryption or irreversible authority exists.
const now='2026-01-01T00:00:00.000001Z',deadline='2026-07-01T00:00:00.000001Z';
const options={allowNonSecurity:true,now:()=>now};
const event={subject_id:'subject',event_id:'event',effective_deleted_at:now,purge_at:deadline};
const job={...event,status:'PENDING' as const,run_id:'run',fence:'1',attempts:1};
const journal:RetentionJournalBackend={evidence:'NON_SECURITY_TEST_DOUBLE',readiness:async()=>true,put:vi.fn(async()=>{}),current:async(_,nonce)=>({event,key_ref:'test-key',nonce,observed_at:now,proof:'NON-SECURITY'}),verify:async()=>true};
test('journal lost external ACK redelivers same event; lost DB ACK recovers without false failure',async()=>{
 const acknowledgeJournal=vi.fn(async()=>{throw new Error('lost ack');});
 const repo={claimJournal:async()=>[job],acknowledgeJournal,journal:async()=>({...job,status:'DELIVERED' as const})};
 expect(await runRetentionJournalBatch(repo,journal,1,options)).toMatchObject({claimed:1,delivered:1,failed:0,evidence:'NON_SECURITY_TEST_DOUBLE'});
 expect(acknowledgeJournal).toHaveBeenCalledTimes(1);
 const failure=vi.fn(async()=>{});
 await runRetentionJournalBatch({...repo,acknowledgeJournal:failure,journal:async()=>job},{...journal,current:async(_,nonce)=>({event:{...event,purge_at:now},key_ref:'test-key',nonce,observed_at:now,proof:'NON-SECURITY'})},1,options);
 expect(failure).toHaveBeenCalledWith(job,false,'INVARIANT_FAILURE');
});
test('all default workers fail before claiming; invalid limit is not clamped',async()=>{
 const claimJournal=vi.fn(),claimCleanup=vi.fn();
 await expect(runRetentionJournalBatch({claimJournal} as never)).rejects.toThrow('UNAVAILABLE');
 await expect(runPhysicalCleanupBatch({claimCleanup} as never)).rejects.toThrow('UNAVAILABLE');
 expect(claimJournal).not.toHaveBeenCalled();expect(claimCleanup).not.toHaveBeenCalled();
 await expect(runRetentionJournalBatch({} as never,journal,101,options)).rejects.toThrow('INVALID_BATCH_LIMIT');
});
test('finalization schedules exact event then authenticates fresh key, envelope inventory and current journal',async()=>{
 const schedule=vi.fn(async()=>({key_ref:'test-key'} as never));
 const key:SubjectKeyDeadlineBackend={evidence:'NON_SECURITY_TEST_DOUBLE',readiness:async()=>true,schedule,current:async(subject,nonce)=>({authority:'NON-SECURITY',subject_id:subject,key_ref:'test-key',purge_at:deadline,status:'SCHEDULED_IRREVERSIBLE',observed_at:now,nonce,signed_attestation:'NON-SECURITY'}),verify:async()=>true};
 const envelope={evidence:'NON_SECURITY_TEST_DOUBLE' as const,readiness:async()=>true,seal:vi.fn(),open:vi.fn(),verifyInventory:async()=>true};
 const authority=new RetentionFinalizationAuthority(key,envelope,journal,options);
 await authority.prepare({...event,key_refs:['test-key'],reconciliation_digest:'digest'});
 expect(schedule).toHaveBeenCalledWith({subject_id:event.subject_id,purge_at:deadline,idempotency_key:event.event_id});
 expect(journal.put).toHaveBeenLastCalledWith(event);
 await expect(authority.prepare({...event,key_refs:['foreign'],reconciliation_digest:'digest'})).rejects.toThrow('KEY_INVENTORY_MISMATCH');
});
test('inventory cannot seal a partial registered set while external manifest contains unknown assets',async()=>{
 const reconcileInventory=vi.fn(async()=>({verified:true as const,manifest_digest:'x',item_count:0}));
 const repository={inventory:async()=>({items:[],verified:false}),observeInventory:vi.fn(),reconcileInventory};
 const backend={evidence:'NON_SECURITY_TEST_DOUBLE' as const,readiness:async()=>true,observe:vi.fn(),verify:async()=>true,
  manifest:async(subject_id:string,nonce:string)=>({subject_id,nonce,ids:['unknown-backup'],observed_at:now,proof:'NON-SECURITY'}),verifyManifest:async()=>true};
 await expect(reconcileRetentionInventory(repository,'subject',backend,options)).rejects.toThrow('INVENTORY_MANIFEST_MISMATCH');
 expect(reconcileInventory).not.toHaveBeenCalled();
});
test('cleanup authenticates exact receipt; foreign ref quarantines without logging error payload',async()=>{
 const cleanup={id:'job',run_id:'run',fence:'3',kind:'OBJECT',opaque_ref:'opaque',attempts:3};const finishCleanup=vi.fn(async()=>{});
 const backend={evidence:'NON_SECURITY_TEST_DOUBLE' as const,readiness:async()=>true,remove:async(_:unknown,nonce:string)=>({id:'job',kind:'OBJECT',opaque_ref:'foreign',nonce,deleted:true as const,observed_at:now,proof:'NON-SECURITY'}),verify:async()=>true};
 expect(await runPhysicalCleanupBatch({claimCleanup:async()=>[cleanup],finishCleanup},backend,1,options)).toMatchObject({completed:0,failed:1});
 expect(finishCleanup).toHaveBeenCalledWith(cleanup,false,'INVARIANT_FAILURE');
});
test('due abandoned staging uses quarantine cleanup, never completed-retention purge',async()=>{
 const checkpoint={subject_id:'subject',run_id:'run',fence:'2',checkpoint_version:'3',phase:'PROJECTING',failure_status:'QUARANTINED'};
 const purge=vi.fn(async()=>{throw new Error('WRONG_RECIPE');});const abandonStaging=vi.fn(async()=>({removed:1,quarantined:true as const}));
 const repository={due:async()=>[checkpoint],purge,abandonStaging};
 expect(await runRetentionPurgeBatch(repository as never,{read:async()=>checkpoint} as never,1)).toMatchObject({subjects:1,removed:1,done:0});
 expect(purge).not.toHaveBeenCalled();expect(abandonStaging).toHaveBeenCalledWith(checkpoint,1);
});
