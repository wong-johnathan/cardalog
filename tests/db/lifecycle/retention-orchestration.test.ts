import { randomUUID } from 'node:crypto';
import { expect,test,vi } from 'vitest';
import { PgDeletionRepository,PgRetentionRepository,type RetentionInventoryItem } from '../../../src/server/lifecycle/projection';
import { DeletionService } from '../../../src/server/lifecycle/service';
import { RetentionService,RetentionFinalizationAuthority,reconcileRetentionInventory,type RetentionJournalBackend,type SuppressionEvent,type RetentionInventoryBackend } from '../../../src/server/lifecycle/retention';
import { RestoreService } from '../../../src/server/lifecycle/restore';
import { RetentionEnvelopeWriter,type RetentionEnvelopeBackend } from '../../../src/server/lifecycle/envelope';
import { requireRetentionLaunch,type SubjectKeyDeadlineBackend } from '../../../src/server/lifecycle/key-deadline';
import { runRetentionJournalBatch } from '../../../src/worker/deletion/retention';
import { runPhysicalCleanupBatch,runRetentionPurgeBatch,type PhysicalCleanupBackend } from '../../../src/worker/deletion/purge';
import { deletionRuntimeFixture } from './deletion-runtime-fixture';
vi.mock('server-only',()=>({}));
// NON-SECURITY ONLY: synthetic byte, fake key state, journal and receipts exercise
// real restricted-LOGIN SQL orchestration, NOT encryption/destruction/backup I/O.
const options={allowNonSecurity:true};
const envelope:RetentionEnvelopeBackend={evidence:'NON_SECURITY_TEST_DOUBLE',readiness:async()=>true,
 seal:async()=>({encrypted_payload:new Uint8Array([1]),key_ref:'NON_SECURITY_TEST_DOUBLE'}),open:async()=>new Uint8Array([9]),verifyInventory:async()=>true};
function authorities(event:SuppressionEvent,destroyed=false) {
 const key:SubjectKeyDeadlineBackend={evidence:'NON_SECURITY_TEST_DOUBLE',readiness:async()=>true,
 schedule:async()=>({key_ref:'NON_SECURITY_TEST_DOUBLE'} as never),
 current:async(subject_id,nonce)=>({authority:'NON-SECURITY',subject_id,key_ref:'NON_SECURITY_TEST_DOUBLE',purge_at:event.purge_at,status:destroyed?'DESTROYED':'SCHEDULED_IRREVERSIBLE',nonce,observed_at:new Date().toISOString(),signed_attestation:'NON-SECURITY'}),verify:async()=>true};
 const journal:RetentionJournalBackend={evidence:'NON_SECURITY_TEST_DOUBLE',readiness:async()=>true,put:async()=>{},
 current:async(_,nonce)=>({event,key_ref:'NON_SECURITY_TEST_DOUBLE',nonce,observed_at:new Date().toISOString(),proof:'NON-SECURITY'}),verify:async()=>true};
 return {key,journal};
}
async function fixture(complete=true) {
 const f=await deletionRuntimeFixture({social:true,photos:true});
 for(const cmd of ['RetentionRead.v1','RetentionSweep.v1','RetentionJournal.v1','RetentionInventory.v1','RestoreSuppression.v1']) await f.db.c.query(`INSERT INTO "${f.db.schema}_guard".command VALUES($1,$2,'SUBJECT_EFFECT',1)`,[f.role,cmd]);
 const deletion=new PgDeletionRepository(f.pool,new RetentionEnvelopeWriter(envelope,options));const retention=new PgRetentionRepository(f.pool);
 if(complete) {
  await f.pool.query('SELECT request_deletion_v1($1,$2)',[f.ids.seller,f.sid]);await f.pool.query('SELECT deletion_acquire_v1($1)',[f.ids.seller]);
  let d=await deletion.read(f.ids.seller);const service=new DeletionService(deletion,{prepare:async()=>{}});
  for(let n=0;n<100 && d.phase!=='DELETED_COMPLETE';n++)d=await service.step(d,1);
  expect(d.phase).toBe('DELETED_COMPLETE');
 }
 return {...f,deletion,retention};
}
test('default backend fails real finalization and read before audit; no retained plaintext or committed deadline',async()=>{
 const f=await fixture(false);try {
  await expect(requireRetentionLaunch()).rejects.toThrow('UNAVAILABLE');
  await expect(new RetentionService(f.retention).read(f.ids.seller,randomUUID())).rejects.toThrow('UNAVAILABLE');
  expect((await f.db.c.query('SELECT count(*)::int n FROM "RetentionReadAudit"')).rows[0].n).toBe(0);
  await f.pool.query('SELECT request_deletion_v1($1,$2)',[f.ids.seller,f.sid]);await f.pool.query('SELECT deletion_acquire_v1($1)',[f.ids.seller]);
  const service=new DeletionService(f.deletion,new RetentionFinalizationAuthority());let d=await f.deletion.read(f.ids.seller);
  for(let n=0;n<100 && d.phase!=='RECONCILING';n++)d=await service.step(d,1);
  expect(d.phase).toBe('RECONCILING');await expect(service.step(d,1)).rejects.toThrow('FINALIZATION_RECONCILIATION_REQUIRED');
  d=await f.deletion.read(f.ids.seller);expect(d.effective_deleted_at).toBeNull();expect(d.purge_at).toBeNull();expect(d.failure_status).toBe('QUARANTINED');
  expect((await f.db.c.query('SELECT count(*)::int n FROM "RetainedEvidence"')).rows[0].n).toBe(0);
  expect((await f.db.c.query('SELECT count(*)::int n FROM "Session" WHERE user_id=$1',[f.ids.seller])).rows[0].n).toBe(0);
  // Migrator-only age/lease fixture. Runtime never gets direct DML bypass.
  for(const table of ['DeletionRecord','DeletionEnvelope'])await f.db.c.query(`ALTER TABLE "${table}" DISABLE TRIGGER guard_admit`);
  await f.db.c.query('ALTER TABLE "DeletionEnvelope" DISABLE TRIGGER immutable_evidence');
  await f.db.c.query('UPDATE "DeletionRecord" SET lease_until=clock_timestamp()-interval \'1 second\'');
  await f.db.c.query('UPDATE "DeletionEnvelope" SET created_at=clock_timestamp()-interval \'2 hours\'');
  await f.db.c.query('ALTER TABLE "DeletionEnvelope" ENABLE TRIGGER immutable_evidence');
  for(const table of ['DeletionRecord','DeletionEnvelope'])await f.db.c.query(`ALTER TABLE "${table}" ENABLE TRIGGER guard_admit`);
  expect(await runRetentionPurgeBatch(f.retention,f.deletion,1)).toMatchObject({subjects:1,removed:1,done:0});
  expect((await f.db.c.query('SELECT count(*)::int n FROM "DeletionEnvelope"')).rows[0].n).toBe(0);
  expect((await f.deletion.read(d.subject_id)).effective_deleted_at).toBeNull();
 }finally{await f.close();}
});
test('restricted scalar read integrates fresh authority and envelope only with NON-SECURITY opt-in, raw data remains denied',async()=>{
 const f=await fixture();try {
  const d=await f.deletion.read(f.ids.seller);const event={subject_id:d.subject_id,event_id:d.finalization_event_id!,effective_deleted_at:d.effective_deleted_at!,purge_at:d.purge_at!};const {key}=authorities(event);
  const id=(await f.db.c.query('SELECT opaque_evidence_id FROM "RetainedEvidence"')).rows[0].opaque_evidence_id;
  await expect(new RetentionService(f.retention,key,envelope).read(d.subject_id,id)).rejects.toThrow('UNAVAILABLE');
  expect(await new RetentionService(f.retention,key,envelope,options).read(d.subject_id,id)).toEqual(new Uint8Array([9]));
  expect((await f.db.c.query('SELECT count(*)::int n FROM "RetentionReadAudit"')).rows[0].n).toBe(1);
  for(const sql of ['SELECT * FROM "RetainedEvidence"','SELECT * FROM "ReadableRetainedEvidence"','SELECT * FROM "DeletionEnvelope"','DELETE FROM "RetentionReadAudit"'])await expect(f.pool.query(sql)).rejects.toMatchObject({code:'42501'});
  await expect(new RetentionService(f.retention,key,envelope,options).read(f.ids.buyer,id)).rejects.toThrow();
  const wrong={...key,verify:async()=>false};const open=vi.fn(envelope.open);
  // Whole-boundary redaction deliberately hides the internal attestation reason.
  await expect(new RetentionService(f.retention,wrong,{...envelope,open},options).read(d.subject_id,id)).rejects.toThrow(/^RETAINED_READ_DENIED$/);
  expect(open).not.toHaveBeenCalled();
 }finally{await f.close();}
});
test('journal delivery retry and physical cleanup receipts use real fences and queues, not deletion proof',async()=>{
 const f=await fixture();try {
  const d=await f.deletion.read(f.ids.seller);const event={subject_id:d.subject_id,event_id:d.finalization_event_id!,effective_deleted_at:d.effective_deleted_at!,purge_at:d.purge_at!};const {journal}=authorities(event);
  await expect(runRetentionJournalBatch(f.retention)).rejects.toThrow('UNAVAILABLE');
  expect(await runRetentionJournalBatch(f.retention,{...journal,put:async()=>{throw new Error('synthetic transport fault');}},1,options)).toMatchObject({claimed:1,failed:1});
  expect((await f.retention.journal(event.event_id))?.status).toBe('PENDING');
  for(const trigger of ['guard_admit','immutable_evidence'])await f.db.c.query(`ALTER TABLE "FinalizationJournalEvent" DISABLE TRIGGER ${trigger}`);
  await f.db.c.query('UPDATE "FinalizationJournalEvent" SET next_attempt=clock_timestamp()-interval \'1 second\'');
  for(const trigger of ['guard_admit','immutable_evidence'])await f.db.c.query(`ALTER TABLE "FinalizationJournalEvent" ENABLE TRIGGER ${trigger}`);
  expect(await runRetentionJournalBatch(f.retention,journal,1,options)).toMatchObject({claimed:1,delivered:1});
  const after=await f.retention.journal(event.event_id);expect(after?.attempts).toBe(2);expect(after?.purge_at).toBe(event.purge_at);
  const cleanup:PhysicalCleanupBackend={evidence:'NON_SECURITY_TEST_DOUBLE',readiness:async()=>true,
   remove:async(job,nonce)=>({id:job.id,kind:job.kind,opaque_ref:job.opaque_ref,nonce,deleted:true,observed_at:new Date().toISOString(),proof:'NON-SECURITY'}),verify:async()=>true};
  await expect(runPhysicalCleanupBatch(f.retention)).rejects.toThrow('UNAVAILABLE');
  expect(await runPhysicalCleanupBatch(f.retention,{...cleanup,remove:async()=>{throw new Error('synthetic transport fault');}},100,options)).toMatchObject({completed:0,failed:1});
  await f.db.c.query('ALTER TABLE "PhysicalCleanupQueue" DISABLE TRIGGER guard_admit');
  await f.db.c.query('UPDATE "PhysicalCleanupQueue" SET next_attempt=clock_timestamp()-interval \'1 second\'');
  await f.db.c.query('ALTER TABLE "PhysicalCleanupQueue" ENABLE TRIGGER guard_admit');
  expect(await runPhysicalCleanupBatch(f.retention,cleanup,100,options)).toMatchObject({completed:1,failed:0});
  expect((await f.db.c.query('SELECT state,attempts FROM "PhysicalCleanupQueue"')).rows).toEqual([{state:'DONE',attempts:2}]);
  expect((await f.deletion.read(d.subject_id)).purge_at).toBe(event.purge_at);
 }finally{await f.close();}
});
test('predeletion restore stays sealed, scrubs credentials through compaction, denies expired read and purges bounded raw bytes',async()=>{
 const f=await fixture(false);try {
  const event={subject_id:f.ids.seller,event_id:randomUUID(),effective_deleted_at:'2025-01-31T12:34:56.123456Z',purge_at:'2025-07-31T12:34:56.123456Z'};
  const {key,journal}=authorities(event,true);
  await expect(new RestoreService(f.retention).step(event.event_id,1)).rejects.toThrow('UNAVAILABLE');
  expect((await f.db.c.query('SELECT count(*)::int n FROM "Session" WHERE user_id=$1',[f.ids.seller])).rows[0].n).toBe(1);
  const restore=new RestoreService(f.retention,f.deletion,key,journal,options);
  // Import verified current suppression FIRST, then acquire the normal subject
  // lease for the existing compaction recipe (no alternate restore SQL).
  expect(await new RestoreService(f.retention,undefined,key,journal,options).step(event.event_id,1)).toMatchObject({sealed:true,outcome:'SUPPRESSED'});
  await f.pool.query('SELECT deletion_acquire_v1($1)',[f.ids.seller]);
  let d=await f.deletion.read(f.ids.seller);
  for(let n=0;n<100 && d.phase!=='DELETED_COMPLETE';n++){expect((await restore.step(event.event_id,1)).sealed).toBe(true);d=await f.deletion.read(f.ids.seller);}
  expect(d.phase).toBe('DELETED_COMPLETE');expect(d.purge_at).toBe(event.purge_at);expect(d.effective_deleted_at).toBe(event.effective_deleted_at);
  expect((await f.db.c.query('SELECT count(*)::int n FROM "Session" WHERE user_id=$1',[f.ids.seller])).rows[0].n).toBe(0);
  const id=(await f.db.c.query('SELECT opaque_evidence_id FROM "RetainedEvidence"')).rows[0].opaque_evidence_id;
  await expect(f.retention.readCiphertext(d.subject_id,id)).rejects.toThrow('RETAINED_READ_DENIED');
  await expect(reconcileRetentionInventory(f.retention,d.subject_id)).rejects.toThrow('UNAVAILABLE');
  const backup=await f.retention.registerInventory({id:randomUUID(),subject_id:d.subject_id,kind:'BACKUP',opaque_ref:randomUUID(),created_at:'2025-07-01T00:00:00.000001Z',expires_at:'2025-07-30T00:00:00.000001Z'});
  const inventory:RetentionInventoryBackend={evidence:'NON_SECURITY_TEST_DOUBLE',readiness:async()=>true,
   manifest:async(subject_id,nonce)=>({subject_id,nonce,ids:[backup.id],observed_at:new Date().toISOString(),proof:'NON-SECURITY'}),verifyManifest:async()=>true,
   observe:async(item,nonce)=>({id:item.id,fence:item.fence,deleted:true,nonce,observed_at:new Date().toISOString(),proof:'NON-SECURITY'}),verify:async()=>true};
  expect((await reconcileRetentionInventory(f.retention,d.subject_id,inventory,options)).verified).toBe(true);
  expect(await runRetentionPurgeBatch(f.retention,f.deletion,1)).toMatchObject({subjects:1,removed:1,done:1,evidence:'SOFTWARE_BOOKKEEPING_ONLY'});
  expect((await f.db.c.query('SELECT count(*)::int n FROM "RetainedEvidence"')).rows[0].n).toBe(0);
  expect((await f.db.c.query('SELECT count(*)::int n FROM "DeletionEnvelope"')).rows[0].n).toBe(0);
  expect((await f.deletion.read(d.subject_id)).purge_at).toBe(event.purge_at);
  expect(await restore.step(event.event_id,1)).toMatchObject({sealed:true,outcome:'RECONCILED'});
 }finally{await f.close();}
});

test('inventory retry after partial success authenticates the complete manifest without updating terminal rows',async()=>{
 const f=await fixture();try {
  const subject=f.ids.seller;
  const items:RetentionInventoryItem[]=[];
  for(let n=0;n<2;n++)items.push(await f.retention.registerInventory({id:randomUUID(),subject_id:subject,kind:'BACKUP',opaque_ref:randomUUID(),created_at:'2025-07-01T00:00:00.000001Z',expires_at:'2025-07-30T00:00:00.000001Z'}));
  let calls=0;const observe=vi.fn(async(item:typeof items[number],nonce:string)=>{
   if(++calls===2)throw new Error('NON-SECURITY partial transport fault');
   return {id:item.id,fence:item.fence,deleted:true,nonce,observed_at:new Date().toISOString(),proof:'NON-SECURITY'};
  });
  const backend:RetentionInventoryBackend={evidence:'NON_SECURITY_TEST_DOUBLE',readiness:async()=>true,
   manifest:async(subject_id,nonce)=>({subject_id,nonce,ids:items.map(i=>i.id),observed_at:new Date().toISOString(),proof:'NON-SECURITY'}),verifyManifest:async()=>true,observe,verify:async()=>true};
  await expect(reconcileRetentionInventory(f.retention,subject,backend,options)).rejects.toThrow('partial transport fault');
  const partial=await f.retention.inventory(subject);expect(partial.verified).toBe(false);
  const terminal=partial.items.find(i=>i.status==='DELETED')!;expect(terminal).toBeDefined();
  await expect(f.pool.query('UPDATE "RetentionInventory" SET status=\'DELETED\'')).rejects.toMatchObject({code:'42501'});
  await expect(reconcileRetentionInventory(f.retention,subject,{...backend,manifest:async(subject_id,nonce)=>({subject_id,nonce,ids:items.filter(i=>i.id!==terminal.id).map(i=>i.id),observed_at:new Date().toISOString(),proof:'NON-SECURITY'})},options)).rejects.toThrow('INVENTORY_MANIFEST_MISMATCH');
  observe.mockClear();
  expect((await reconcileRetentionInventory(f.retention,subject,backend,options)).verified).toBe(true);
  expect(observe).toHaveBeenCalledTimes(1);expect(observe.mock.calls[0]![0].id).not.toBe(terminal.id);
  expect((await f.retention.inventory(subject)).items.find(i=>i.id===terminal.id)).toEqual(terminal);
  observe.mockClear();expect((await reconcileRetentionInventory(f.retention,subject,backend,options)).verified).toBe(true);
  expect(observe).not.toHaveBeenCalled();
 }finally{await f.close();}
});

async function historicalFixture() {
 const f=await fixture(false);
 try {
  const event={subject_id:f.ids.seller,event_id:randomUUID(),effective_deleted_at:'2025-01-31T12:34:56.123456Z',purge_at:'2025-07-31T12:34:56.123456Z'};
  const {key,journal}=authorities(event,true);
  await f.retention.suppressRestore(event,100);await f.pool.query('SELECT deletion_acquire_v1($1)',[event.subject_id]);
  let d=await f.deletion.read(event.subject_id);const service=new DeletionService(f.deletion);
  for(let n=0;n<100 && d.phase!=='RECONCILING';n++)d=await service.step(d,100);
  expect(d.phase).toBe('RECONCILING');await f.retention.finishRestore(d);
  expect((await f.deletion.read(event.subject_id)).phase).toBe('DELETED_COMPLETE');
  return {...f,event,key,journal};
 }catch(error){await f.close();throw error;}
}

test('inventory can seal backup deletion then retire the journal and retry with unchanged terminal fences',async()=>{
 const f=await historicalFixture();try {
  const subject=f.ids.seller;
  const backup=await f.retention.registerInventory({id:randomUUID(),subject_id:subject,kind:'BACKUP',opaque_ref:randomUUID(),created_at:'2025-07-01T00:00:00.000001Z',expires_at:'2025-07-30T00:00:00.000001Z'});
  const journal=await f.retention.registerInventory({id:randomUUID(),subject_id:subject,kind:'JOURNAL',opaque_ref:randomUUID(),created_at:f.event.effective_deleted_at,expires_at:'2025-08-30T12:34:56.123456Z'});
  let retire=false;const observe=vi.fn(async(item:typeof backup,nonce:string)=>({id:item.id,fence:item.fence,deleted:item.kind!=='JOURNAL'||retire,nonce,observed_at:new Date().toISOString(),proof:'NON-SECURITY'}));
  const backend:RetentionInventoryBackend={evidence:'NON_SECURITY_TEST_DOUBLE',readiness:async()=>true,
   manifest:async(subject_id,nonce)=>({subject_id,nonce,ids:[backup.id,journal.id],observed_at:new Date().toISOString(),proof:'NON-SECURITY'}),verifyManifest:async()=>true,observe,verify:async()=>true};
  expect((await reconcileRetentionInventory(f.retention,subject,backend,options)).verified).toBe(true);
  const first=await f.retention.inventory(subject);expect(first.items.find(i=>i.id===backup.id)?.status).toBe('DELETED');expect(first.items.find(i=>i.id===journal.id)?.status).toBe('PRESENT');
  retire=true;observe.mockClear();expect((await reconcileRetentionInventory(f.retention,subject,backend,options)).verified).toBe(true);
  expect(observe).toHaveBeenCalledTimes(1);expect(observe.mock.calls[0]![0].id).toBe(journal.id);
  const retired=await f.retention.inventory(subject);expect(retired.items.every(i=>i.status==='DELETED')).toBe(true);
  observe.mockClear();expect((await reconcileRetentionInventory(f.retention,subject,backend,options)).verified).toBe(true);
  expect(observe).not.toHaveBeenCalled();expect((await f.retention.inventory(subject)).items).toEqual(retired.items);
 }finally{await f.close();}
});

test('two-journal orchestration resumes after committed retirement and rolled-back second observation',async()=>{
 const f=await historicalFixture();try {
  const subject=f.ids.seller;
  const backup=await f.retention.registerInventory({id:randomUUID(),subject_id:subject,kind:'BACKUP',opaque_ref:randomUUID(),created_at:'2025-07-01T00:00:00.000001Z',expires_at:'2025-07-30T00:00:00.000001Z'});
  const journals:RetentionInventoryItem[]=[];
  for(let n=0;n<2;n++)journals.push(await f.retention.registerInventory({id:randomUUID(),subject_id:subject,kind:'JOURNAL',opaque_ref:randomUUID(),created_at:f.event.effective_deleted_at,expires_at:'2025-08-30T12:34:56.123456Z'}));
  const ids=[backup.id,...journals.map(i=>i.id)];
  let retire=false;
  const observe=vi.fn(async(item:RetentionInventoryItem,nonce:string)=>({id:item.id,fence:item.fence,deleted:item.kind!=='JOURNAL'||retire,nonce,observed_at:new Date().toISOString(),proof:'NON-SECURITY'}));
  const manifest=vi.fn(async(subject_id:string,nonce:string)=>({subject_id,nonce,ids,observed_at:new Date().toISOString(),proof:'NON-SECURITY'}));
  const backend:RetentionInventoryBackend={evidence:'NON_SECURITY_TEST_DOUBLE',readiness:async()=>true,manifest,verifyManifest:async()=>true,observe,verify:async()=>true};
  const exactSeal=async()=>expect((await f.db.c.query(`SELECT s.item_count,s.manifest_digest=encode(sha256(convert_to((SELECT jsonb_agg(to_jsonb(i) ORDER BY id)::text FROM "RetentionInventory" i WHERE i.subject_id=s.subject_id),'UTF8')),'hex') exact_digest FROM "RetentionInventorySeal" s WHERE subject_id=$1`,[subject])).rows).toEqual([{item_count:3,exact_digest:true}]);
  expect((await reconcileRetentionInventory(f.retention,subject,backend,options)).verified).toBe(true);
  const sealed=await f.retention.inventory(subject);
  expect(sealed.items.find(i=>i.id===backup.id)?.status).toBe('DELETED');
  expect(sealed.items.filter(i=>i.kind==='JOURNAL').map(i=>i.status)).toEqual(['PRESENT','PRESENT']);
  await exactSeal();
  retire=true;observe.mockClear();
  let retired:RetentionInventoryItem|undefined,rolledBack:RetentionInventoryItem|undefined;
  const interrupted={
   inventory:(s:string)=>f.retention.inventory(s),
   reconcileInventory:(s:string,items:readonly string[])=>f.retention.reconcileInventory(s,items),
   observeInventory:async(id:string,fence:string,deleted:boolean)=>{
    if(!retired){retired=await f.retention.observeInventory(id,fence,deleted);return retired;}
    // Real restricted LOGIN transaction executes the second observation, then
    // rolls back. The first retirement was committed by a separate pool call.
    const c=await f.pool.connect();try {
     await c.query('BEGIN');
     const result=await c.query('SELECT retention_observe_inventory_v1($1,$2,$3) result',[id,fence,deleted]);
     rolledBack=result.rows[0].result as RetentionInventoryItem;
     await c.query('ROLLBACK');
    }finally{c.release();}
    throw new Error('NON-SECURITY interruption after second observation rollback');
   },
  };
  await expect(reconcileRetentionInventory(interrupted,subject,backend,options)).rejects.toThrow('interruption after second observation rollback');
  expect(observe).toHaveBeenCalledTimes(2);expect(retired?.status).toBe('DELETED');expect(rolledBack?.status).toBe('DELETED');
  const partial=await f.retention.inventory(subject);expect(partial.verified).toBe(true);
  expect(partial.items.find(i=>i.id===retired!.id)).toEqual(retired);
  const remaining=partial.items.find(i=>i.id===rolledBack!.id)!;
  expect(remaining).toEqual(sealed.items.find(i=>i.id===remaining.id));expect(remaining.status).toBe('PRESENT');
  await exactSeal();
  for(const invalid of [ids.filter(id=>id!==retired!.id),[...ids,ids[0]!],[...ids,randomUUID()]]) {
   observe.mockClear();
   await expect(reconcileRetentionInventory(f.retention,subject,{...backend,manifest:async(subject_id,nonce)=>({subject_id,nonce,ids:invalid,observed_at:new Date().toISOString(),proof:'NON-SECURITY'})},options)).rejects.toThrow('INVENTORY_MANIFEST_MISMATCH');
   expect(observe).not.toHaveBeenCalled();expect(await f.retention.inventory(subject)).toEqual(partial);
  }
  await expect(f.retention.observeInventory(retired!.id,sealed.items.find(i=>i.id===retired!.id)!.fence,true)).rejects.toThrow('STALE_INVENTORY_FENCE');
  for(const sql of ['SELECT * FROM "RetentionInventory"','UPDATE "RetentionInventory" SET status=\'DELETED\''])await expect(f.pool.query(sql)).rejects.toMatchObject({code:'42501'});
  observe.mockClear();manifest.mockClear();
  const result=await reconcileRetentionInventory(f.retention,subject,backend,options);
  expect(result).toMatchObject({verified:true,item_count:3});expect(manifest).toHaveBeenCalledTimes(1);
  expect(observe).toHaveBeenCalledTimes(1);expect(observe.mock.calls[0]![0]).toEqual(remaining);
  const finished=await f.retention.inventory(subject);expect(finished.items.every(i=>i.status==='DELETED')).toBe(true);
  expect(finished.items.find(i=>i.id===backup.id)).toEqual(sealed.items.find(i=>i.id===backup.id));
  expect(finished.items.find(i=>i.id===retired!.id)).toEqual(retired);await exactSeal();
  const seal=(await f.db.c.query('SELECT manifest_digest FROM "RetentionInventorySeal" WHERE subject_id=$1',[subject])).rows[0];
  expect(result.manifest_digest).toBe(seal.manifest_digest);
  observe.mockClear();manifest.mockClear();expect(await reconcileRetentionInventory(f.retention,subject,backend,options)).toMatchObject({verified:true,item_count:3,manifest_digest:result.manifest_digest});
  expect(manifest).toHaveBeenCalledTimes(1);expect(observe).not.toHaveBeenCalled();expect(await f.retention.inventory(subject)).toEqual(finished);
 }finally{await f.close();}
});

test('DELETED_COMPLETE restore applies suppression through the shared gate even before purge is due',async()=>{
 const f=await fixture();try {
  const d=await f.deletion.read(f.ids.seller),event={subject_id:d.subject_id,event_id:d.finalization_event_id!,effective_deleted_at:d.effective_deleted_at!,purge_at:d.purge_at!};const {key,journal}=authorities(event);
  const restore=new RestoreService(f.retention,f.deletion,key,journal,options);
  expect(await restore.step(event.event_id)).toMatchObject({sealed:true,outcome:'SUPPRESSED'});
  expect((await f.db.c.query('SELECT status FROM "RestoreSuppression"')).rows).toEqual([{status:'APPLIED'}]);
  expect(await f.deletion.read(d.subject_id)).toEqual(d);
 }finally{await f.close();}
});

test('PURGED restore applies newly imported suppression before reporting reconciliation, including retries',async()=>{
 const f=await historicalFixture();try {
  await f.retention.purge(await f.deletion.read(f.ids.seller),100);
  const d=await f.deletion.read(f.ids.seller);expect(d.phase).toBe('PURGED');
  await f.retention.reconcileInventory(f.ids.seller,[]);
  // Migrator-only backup fixture: completed state without the imported journal.
  await f.db.c.query('ALTER TABLE "RestoreSuppression" DISABLE TRIGGER guard_admit');
  await f.db.c.query('DELETE FROM "RestoreSuppression"');
  await f.db.c.query('ALTER TABLE "RestoreSuppression" ENABLE TRIGGER guard_admit');
  const restore=new RestoreService(f.retention,f.deletion,f.key,f.journal,options);
  expect(await restore.step(f.event.event_id)).toMatchObject({sealed:true,outcome:'RECONCILED'});
  expect((await f.db.c.query('SELECT status FROM "RestoreSuppression"')).rows).toEqual([{status:'APPLIED'}]);
  expect(await restore.step(f.event.event_id)).toMatchObject({sealed:true,outcome:'RECONCILED'});expect(await f.deletion.read(f.ids.seller)).toEqual(d);
 }finally{await f.close();}
});

for(const phase of ['DELETED_COMPLETE','PURGED'] as const)test(`${phase} restore rejects resurrected raw staging through RestoreService, never reports reconciliation`,async()=>{
 const f=await historicalFixture();try {
  if(phase==='PURGED')await f.retention.purge(await f.deletion.read(f.ids.seller),100);
  const d=await f.deletion.read(f.ids.seller);expect(d.phase).toBe(phase);
  await f.retention.reconcileInventory(f.ids.seller,[]);
  // Deliberately inconsistent backup seeded by migrator only, not runtime DML.
  await f.db.c.query('ALTER TABLE "DeletionEnvelope" DISABLE TRIGGER guard_admit');
  await f.db.c.query('INSERT INTO "DeletionEnvelope"(subject_id,phase,opaque_evidence_id,encrypted_payload,key_ref,schema_version) VALUES($1,\'PROJECTING\',$2,$3,\'NON_SECURITY_TEST_DOUBLE\',1)',[f.ids.seller,randomUUID(),Buffer.from([1])]);
  await f.db.c.query('ALTER TABLE "DeletionEnvelope" ENABLE TRIGGER guard_admit');
  await expect(f.pool.query('SELECT * FROM "DeletionEnvelope"')).rejects.toMatchObject({code:'42501'});
  await expect(new RestoreService(f.retention,f.deletion,f.key,f.journal,options).step(f.event.event_id)).rejects.toThrow('DELETION_RAW_REMAINS');
  expect(await f.deletion.read(f.ids.seller)).toEqual(d);
 }finally{await f.close();}
});
