import { expect,test,vi } from 'vitest';
import { reconcileRetentionInventory, RetentionFinalizationAuthority, type RetentionJournalBackend } from '../../src/server/lifecycle/retention';
import { runRetentionJournalBatch } from '../../src/worker/deletion/retention';
import { runPhysicalCleanupBatch,runRetentionPurgeBatch } from '../../src/worker/deletion/purge';
import { parseObjectCleanupAuthorization,validateCompleteAbsence,validateWriterClosure } from '../../src/worker/deletion/pending-cleanup';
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
 const remove=vi.fn(async(_:unknown,nonce:string)=>({id:'job',kind:'OBJECT',opaque_ref:'foreign',nonce,deleted:true as const,observed_at:now,proof:'NON-SECURITY'}));
 const backend={evidence:'NON_SECURITY_TEST_DOUBLE' as const,readiness:async()=>true,remove,verify:async()=>true};
 const authorizeObjectCleanupV2=vi.fn(async()=>({opaque_ref:'opaque',cleanup_class:'EXISTING_OBJECT' as const,not_before:null}));
 expect(await runPhysicalCleanupBatch({claimCleanup:async()=>[cleanup],authorizeObjectCleanupV2,finishCleanup},backend,1,options)).toMatchObject({completed:0,failed:1});
 expect(remove).toHaveBeenCalledOnce();
 expect(finishCleanup).toHaveBeenCalledWith(cleanup,false,'INVARIANT_FAILURE');
});
test('valid unmarked cleanup retains the legacy verified finish path',async()=>{
 const cleanup={id:'job',run_id:'run',fence:'3',kind:'OBJECT',opaque_ref:'opaque',attempts:1};const finishCleanup=vi.fn(async()=>{});
 const remove=vi.fn(async(_:unknown,nonce:string)=>({id:'job',kind:'OBJECT',opaque_ref:'opaque',nonce,deleted:true as const,observed_at:now,proof:'NON-SECURITY'}));
 const backend={evidence:'NON_SECURITY_TEST_DOUBLE' as const,readiness:async()=>true,remove,verify:async()=>true};
 const repository={claimCleanup:async()=>[cleanup],authorizeObjectCleanupV2:async()=>({opaque_ref:'opaque',cleanup_class:'EXISTING_OBJECT' as const,not_before:null}),finishCleanup};
 expect(await runPhysicalCleanupBatch(repository,backend,1,options)).toMatchObject({completed:1,failed:0});
 expect(remove).toHaveBeenCalledOnce();expect(finishCleanup).toHaveBeenCalledWith(cleanup,true);
});
test.each([
 ['absence predates writer closure',false,true],
 ['absence becomes stale while its verifier is awaited',true,false],
] as const)('marked pending cleanup rejects %s',async(_name,delayVerification,absenceBeforeClosure)=>{
 let clock='2026-01-01T00:00:20.000Z';
 const cleanup={id:'job',run_id:'run',fence:'3',kind:'OBJECT',opaque_ref:'opaque',attempts:1};
 const finishPendingUploadCleanup=vi.fn(async()=>{}),finishCleanup=vi.fn(async()=>{});
 const repository={claimCleanup:async()=>[cleanup],authorizeObjectCleanupV2:async()=>({opaque_ref:'opaque',cleanup_class:'PENDING_UPLOAD' as const,not_before:'2025-12-31T23:59:59.000Z'}),finishPendingUploadCleanup,finishCleanup};
 const backend={evidence:'NON_SECURITY_TEST_DOUBLE' as const,readiness:async()=>true,remove:vi.fn(),verify:vi.fn(),
  closeWriters:async(_:unknown,nonce:string)=>({id:'job',opaque_ref:'opaque',generation:'mapping-v1',nonce,closed_at:'2026-01-01T00:00:10.000Z',contract:'WRITERS_CLOSED' as const,proof:'SYNTHETIC'}),
  verifyWritersClosed:async()=>true,
  removePending:async(_:unknown,nonce:string,_closure:unknown,reauthorize:()=>Promise<void>)=>{await reauthorize();return {id:'job',kind:'OBJECT',opaque_ref:'opaque',generation:'mapping-v1',nonce,deleted:true as const,observed_at:absenceBeforeClosure?'2026-01-01T00:00:09.000Z':'2026-01-01T00:00:20.000Z',contract:'COMPLETE_ABSENCE' as const,proof:'SYNTHETIC'};},
  verifyCompleteAbsence:async()=>{if(delayVerification)clock='2026-01-01T00:00:51.000Z';return true;}};
 expect(await runPhysicalCleanupBatch(repository,backend as never,1,{allowNonSecurity:true,now:()=>clock})).toMatchObject({completed:0,failed:1});
 expect(finishPendingUploadCleanup).not.toHaveBeenCalled();
});
test.each([
 ['later microsecond','2026-01-01T00:00:10.000003Z',true],
 ['equal microsecond','2026-01-01T00:00:10.000002Z',true],
 ['earlier microsecond','2026-01-01T00:00:10.000001Z',false],
] as const)('marked pending cleanup accepts only causal %s absence evidence',async(_name,observedAt,accepted)=>{
 const cleanup={id:'job',run_id:'run',fence:'3',kind:'OBJECT',opaque_ref:'opaque',attempts:1};
 const finishPendingUploadCleanup=vi.fn(async()=>{}),finishCleanup=vi.fn(async()=>{});
 const repository={claimCleanup:async()=>[cleanup],authorizeObjectCleanupV2:async()=>({opaque_ref:'opaque',cleanup_class:'PENDING_UPLOAD' as const,not_before:'2025-12-31T23:59:59.000001Z'}),finishPendingUploadCleanup,finishCleanup};
 const backend={evidence:'NON_SECURITY_TEST_DOUBLE' as const,readiness:async()=>true,remove:vi.fn(),verify:vi.fn(),
  closeWriters:async(_:unknown,nonce:string)=>({id:'job',opaque_ref:'opaque',generation:'mapping-v1',nonce,closed_at:'2026-01-01T00:00:10.000002Z',contract:'WRITERS_CLOSED' as const,proof:'SYNTHETIC'}),
  verifyWritersClosed:async()=>true,
  removePending:async(_:unknown,nonce:string,_closure:unknown,reauthorize:()=>Promise<void>)=>{await reauthorize();return {id:'job',kind:'OBJECT',opaque_ref:'opaque',generation:'mapping-v1',nonce,deleted:true as const,observed_at:observedAt,contract:'COMPLETE_ABSENCE' as const,proof:'SYNTHETIC'};},
  verifyCompleteAbsence:async()=>true};
 expect(await runPhysicalCleanupBatch(repository,backend as never,1,{allowNonSecurity:true,now:()=> '2026-01-01T00:00:20.000001Z'}))
  .toMatchObject(accepted?{completed:1,failed:0}:{completed:0,failed:1});
 expect(finishPendingUploadCleanup).toHaveBeenCalledTimes(accepted?1:0);
});
test('marked pending cleanup requires typed writer closure and complete absence before pending finish',async()=>{
 const cleanup={id:'job',run_id:'run',fence:'3',kind:'OBJECT',opaque_ref:'opaque',attempts:1};
 const authorizeObjectCleanupV2=vi.fn(async()=>({opaque_ref:'opaque',cleanup_class:'PENDING_UPLOAD' as const,not_before:'2025-12-31T23:59:59.000001Z'}));
 const finishPendingUploadCleanup=vi.fn(async()=>{});const finishCleanup=vi.fn(async()=>{});
 const backend={evidence:'NON_SECURITY_TEST_DOUBLE' as const,readiness:async()=>true,
  closeWriters:vi.fn(async(_:unknown,nonce:string)=>({id:'job',opaque_ref:'opaque',generation:'mapping-v1',nonce,closed_at:now,contract:'WRITERS_CLOSED' as const,proof:'SYNTHETIC_CLOSED'})),
  verifyWritersClosed:vi.fn(async()=>true),
  removePending:vi.fn(async(_:unknown,nonce:string,_closure:unknown,reauthorize:()=>Promise<void>)=>{await reauthorize();return {id:'job',kind:'OBJECT',opaque_ref:'opaque',generation:'mapping-v1',nonce,deleted:true as const,observed_at:now,contract:'COMPLETE_ABSENCE' as const,proof:'SYNTHETIC_ABSENCE'};}),
  verifyCompleteAbsence:vi.fn(async()=>true),
  remove:vi.fn(async()=>{throw new Error('LEGACY_REMOVE_MUST_NOT_RUN');}),verify:vi.fn(async()=>false)};
 expect(await runPhysicalCleanupBatch({claimCleanup:async()=>[cleanup],authorizeObjectCleanupV2,finishPendingUploadCleanup,finishCleanup} as never,backend as never,1,options))
  .toMatchObject({completed:1,failed:0});
 expect(authorizeObjectCleanupV2).toHaveBeenCalledTimes(4);
 expect(finishPendingUploadCleanup).toHaveBeenCalledWith(cleanup);
 expect(finishCleanup).not.toHaveBeenCalled();
});
test('marked pending cleanup fails closed when writer closure is unavailable',async()=>{
 const cleanup={id:'job',run_id:'run',fence:'3',kind:'OBJECT',opaque_ref:'opaque',attempts:1};const finishCleanup=vi.fn(async()=>{});
 const backend={evidence:'NON_SECURITY_TEST_DOUBLE' as const,readiness:async()=>true,remove:vi.fn(),verify:vi.fn()};
 expect(await runPhysicalCleanupBatch({claimCleanup:async()=>[cleanup],authorizeObjectCleanupV2:async()=>({opaque_ref:'opaque',cleanup_class:'PENDING_UPLOAD',not_before:'2025-12-31T23:59:59.000001Z'}),finishPendingUploadCleanup:vi.fn(),finishCleanup} as never,backend as never,1,options))
  .toMatchObject({completed:0,failed:1});
 expect(backend.remove).not.toHaveBeenCalled();
 expect(finishCleanup).toHaveBeenCalledWith(cleanup,false,'UNAVAILABLE');
});
test('marked cleanup binds the authorization class and immutable lower bound across reauthorization',async()=>{
 const cleanup={id:'job',run_id:'run',fence:'3',kind:'OBJECT',opaque_ref:'opaque',attempts:1};const finishCleanup=vi.fn(async()=>{});
 const authorizeObjectCleanupV2=vi.fn().mockResolvedValueOnce({opaque_ref:'opaque',cleanup_class:'PENDING_UPLOAD',not_before:'2025-12-31T23:59:59.000001Z'})
  .mockResolvedValue({opaque_ref:'opaque',cleanup_class:'EXISTING_OBJECT',not_before:null});
 const backend={evidence:'NON_SECURITY_TEST_DOUBLE' as const,readiness:async()=>true,remove:vi.fn(),verify:vi.fn(),
  closeWriters:async(_:unknown,nonce:string)=>({id:'job',opaque_ref:'opaque',generation:'mapping-v1',nonce,closed_at:now,contract:'WRITERS_CLOSED' as const,proof:'SYNTHETIC'}),
  verifyWritersClosed:async()=>true,removePending:vi.fn(),verifyCompleteAbsence:vi.fn()};
 expect(await runPhysicalCleanupBatch({claimCleanup:async()=>[cleanup],authorizeObjectCleanupV2,finishPendingUploadCleanup:vi.fn(),finishCleanup} as never,backend as never,1,options))
  .toMatchObject({completed:0,failed:1});
 expect(backend.removePending).not.toHaveBeenCalled();
 expect(finishCleanup).toHaveBeenCalledWith(cleanup,false,'INVARIANT_FAILURE');
});
test('pending cleanup rejects open authorization and forged, stale-generation, truncated or extended evidence shapes',()=>{
 const cleanup={id:'job',run_id:'run',fence:'3',kind:'OBJECT',opaque_ref:'opaque',attempts:1};
 expect(()=>parseObjectCleanupAuthorization({opaque_ref:'opaque',cleanup_class:'UNKNOWN',not_before:null})).toThrow('INVALID_CLEANUP_AUTHORIZATION');
 expect(()=>parseObjectCleanupAuthorization({opaque_ref:'opaque',cleanup_class:'PENDING_UPLOAD',not_before:'future'})).toThrow('INVALID_CLEANUP_AUTHORIZATION');
 expect(parseObjectCleanupAuthorization({opaque_ref:'opaque',cleanup_class:'PENDING_UPLOAD',not_before:'2026-01-01T00:00:00.000001+00:00'})).toMatchObject({cleanup_class:'PENDING_UPLOAD'});
 expect(()=>parseObjectCleanupAuthorization({opaque_ref:'opaque',cleanup_class:'PENDING_UPLOAD',not_before:now,extra:true})).toThrow('INVALID_CLEANUP_AUTHORIZATION');
 const closure={id:'job',opaque_ref:'opaque',generation:'mapping-v1',nonce:'closure-nonce',closed_at:now,contract:'WRITERS_CLOSED',proof:'SYNTHETIC'} as const;
 expect(()=>validateWriterClosure({...closure,opaque_ref:'foreign'},cleanup,'closure-nonce')).toThrow('INVALID_WRITER_CLOSURE');
 expect(()=>validateWriterClosure({...closure,proof:''},cleanup,'closure-nonce')).toThrow('INVALID_WRITER_CLOSURE');
 expect(()=>validateWriterClosure({...closure,extra:'payload'},cleanup,'closure-nonce')).toThrow('INVALID_WRITER_CLOSURE');
 const absence={id:'job',kind:'OBJECT',opaque_ref:'opaque',generation:'mapping-v1',nonce:'delete-nonce',deleted:true,observed_at:now,contract:'COMPLETE_ABSENCE',proof:'SYNTHETIC'} as const;
 expect(()=>validateCompleteAbsence({...absence,generation:'stale'},cleanup,'delete-nonce',closure)).toThrow('INVALID_COMPLETE_ABSENCE');
 expect(()=>validateCompleteAbsence({...absence,contract:'PARTIAL'},cleanup,'delete-nonce',closure)).toThrow('INVALID_COMPLETE_ABSENCE');
 expect(()=>validateCompleteAbsence({...absence,proof:''},cleanup,'delete-nonce',closure)).toThrow('INVALID_COMPLETE_ABSENCE');
 expect(()=>validateCompleteAbsence({...absence,raw_key:'forbidden'},cleanup,'delete-nonce',closure)).toThrow('INVALID_COMPLETE_ABSENCE');
});
test('due abandoned staging uses quarantine cleanup, never completed-retention purge',async()=>{
 const checkpoint={subject_id:'subject',run_id:'run',fence:'2',checkpoint_version:'3',phase:'PROJECTING',failure_status:'QUARANTINED'};
 const purge=vi.fn(async()=>{throw new Error('WRONG_RECIPE');});const abandonStaging=vi.fn(async()=>({removed:1,quarantined:true as const}));
 const repository={due:async()=>[checkpoint],purge,abandonStaging};
 expect(await runRetentionPurgeBatch(repository as never,{read:async()=>checkpoint} as never,1)).toMatchObject({subjects:1,removed:1,done:0});
 expect(purge).not.toHaveBeenCalled();expect(abandonStaging).toHaveBeenCalledWith(checkpoint,1);
});
