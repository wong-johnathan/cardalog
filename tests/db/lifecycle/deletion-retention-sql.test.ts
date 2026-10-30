import { randomUUID } from 'node:crypto';
import { expect,test,vi } from 'vitest';
import { PgDeletionRepository,PgRetentionRepository } from '../../../src/server/lifecycle/projection';
import { DeletionService } from '../../../src/server/lifecycle/service';
import { deletionRuntimeFixture } from './deletion-runtime-fixture';
vi.mock('server-only',()=>({}));
// Synthetic ciphertext/authority progression is NON-SECURITY orchestration only.
test('exact runtime cutoff predicate is strict at both microsecond deadlines and not frozen by a long transaction',async()=>{
 const f=await deletionRuntimeFixture();try {
  // The same private predicate used by read/audit; arbitrary deadlines avoid
  // constructing impossible calendar inverses on e.g. Oct31 -> Apr30.
  await f.db.c.query('BEGIN');
  const deadline=(await f.db.c.query(`SELECT to_char((clock_timestamp()+interval '0.1 seconds') AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') t`)).rows[0].t;
  expect((await f.db.c.query('SELECT retention_cutoff_v1($1,$1) allowed',[deadline])).rows[0].allowed).toBe(true);
  await f.db.c.query('SELECT pg_sleep(0.15)');
  expect((await f.db.c.query('SELECT retention_cutoff_v1($1,$1) allowed',[deadline])).rows[0].allowed).toBe(false);
  expect((await f.db.c.query(`SELECT retention_cutoff_v1(clock_timestamp(),clock_timestamp()+interval '1 day') subject,retention_cutoff_v1(clock_timestamp()+interval '1 day',clock_timestamp()) evidence,retention_cutoff_v1(NULL,clock_timestamp()+interval '1 day') missing`)).rows[0]).toEqual({subject:false,evidence:false,missing:false});
  const body=(await f.db.c.query("SELECT prosrc FROM pg_proc WHERE oid='retention_cutoff_v1(timestamptz,timestamptz)'::regprocedure")).rows[0].prosrc;
  expect(body).toContain('observed<subject_deadline AND observed<evidence_deadline');expect(body).toContain('clock_timestamp()');expect(body).not.toContain('now()');
  await f.db.c.query('ROLLBACK');
  await expect(f.pool.query("SELECT retention_cutoff_v1(clock_timestamp(),clock_timestamp())")).rejects.toMatchObject({code:'42501'});
 } finally {await f.close();}
});
async function fixture() {
 const f=await deletionRuntimeFixture();
 await f.pool.query('SELECT request_deletion_v1($1,$2)',[f.ids.seller,f.sid]);await f.pool.query('SELECT deletion_acquire_v1($1)',[f.ids.seller]);
 const repo=new PgDeletionRepository(f.pool,{async seal(){return {encrypted_payload:Buffer.from([1]),key_ref:'NON_SECURITY_TEST_DOUBLE'};}});
 const service=new DeletionService(repo,{async prepare(){}});let d=await repo.read(f.ids.seller);
 for(let n=0;n<100 && d.phase!=='DELETED_COMPLETE';n++)d=await service.step(d,1);
 expect(d.phase).toBe('DELETED_COMPLETE');
 for(const command of ['RetentionRead.v1','RetentionSweep.v1','RetentionJournal.v1','RetentionInventory.v1','RestoreSuppression.v1']) await f.db.c.query(`INSERT INTO "${f.db.schema}_guard".command VALUES($1,$2,'SUBJECT_EFFECT',1)`,[f.role,command]);
 return {...f,d};
}
test('retained read is subject-authorized, audited, scalar and current-clock gated; no raw read/DML',async()=>{
 const f=await fixture();try {
  const id=(await f.db.c.query('SELECT opaque_evidence_id FROM "RetainedEvidence"')).rows[0].opaque_evidence_id;
  const args=[f.ids.seller,id,randomUUID()];
  await expect(f.pool.query('SELECT retention_read_v1($1,$2,$3)',args)).rejects.toThrow('COMMITTED_READ_AUDIT_REQUIRED');
  const c=await f.pool.connect();try {
   await c.query('BEGIN');const uncommitted=[f.ids.seller,id,randomUUID()];await c.query('SELECT retention_audit_v1($1,$2,$3)',uncommitted);
   await expect(c.query('SELECT retention_read_v1($1,$2,$3)',uncommitted)).rejects.toThrow('COMMITTED_READ_AUDIT_REQUIRED');await c.query('ROLLBACK');
  }finally{c.release();}
  await f.pool.query('SELECT retention_audit_v1($1,$2,$3)',args);
  expect((await f.pool.query('SELECT retention_read_v1($1,$2,$3) evidence',args)).rows[0].evidence.key_ref).toBe('NON_SECURITY_TEST_DOUBLE');
  expect((await f.db.c.query('SELECT count(*)::int n FROM "RetentionReadAudit"')).rows[0].n).toBe(1);
  expect((await new PgRetentionRepository(f.pool).readCiphertext(f.ids.seller,id)).ciphertext).toBe('01');
  for(const sql of ['SELECT * FROM "RetainedEvidence"','SELECT * FROM "DeletionEnvelope"','SELECT * FROM "ReadableRetainedEvidence"','DELETE FROM "RetentionReadAudit"','UPDATE "FinalizationJournalEvent" SET status=\'DELIVERED\'']) await expect(f.pool.query(sql)).rejects.toMatchObject({code:'42501'});
  await expect(f.pool.query('SELECT retention_read_v1($1,$2,$3)',[f.ids.buyer,id,randomUUID()])).rejects.toThrow('FORBIDDEN');
 } finally {await f.close();}
});
test('journal claim/ack/recovery preserves identity and timestamps; stale fence and changed duplicate deny',async()=>{
 const f=await fixture();try {
  const before=(await f.db.c.query('SELECT event_id,effective_deleted_at::text,purge_at::text FROM "FinalizationJournalEvent"')).rows[0];
  const retention=new PgRetentionRepository(f.pool);const job=(await retention.claimJournal(1))[0]!;expect(job.event_id).toBe(f.d.finalization_event_id);
  await expect(f.pool.query('SELECT retention_ack_journal_v1($1,$2,$3,$4,$5,true,NULL)',[job.event_id,job.run_id,String(BigInt(job.fence)+1n),f.d.effective_deleted_at,f.d.purge_at])).rejects.toThrow('STALE_JOURNAL_FENCE');
  const args=[job.event_id,job.run_id,job.fence,f.d.effective_deleted_at,f.d.purge_at];
  await retention.acknowledgeJournal(job,true);
  await f.pool.query('SELECT retention_ack_journal_v1($1,$2,$3,$4,$5,true,NULL)',args);
  expect((await retention.journal(job.event_id))?.status).toBe('DELIVERED');
  await expect(f.pool.query('SELECT retention_ack_journal_v1($1,$2,$3,clock_timestamp(),$4,true,NULL)',[job.event_id,job.run_id,job.fence,f.d.purge_at])).rejects.toThrow('JOURNAL_EVENT_CONFLICT');
  expect((await f.db.c.query('SELECT event_id,effective_deleted_at::text,purge_at::text FROM "FinalizationJournalEvent"')).rows[0]).toEqual(before);
 } finally {await f.close();}
});
test('inventory starts unknown, verifies exact manifest and fences observed expiry; no premature journal retirement',async()=>{
 const f=await fixture();try {
  const id=randomUUID();
  const row=(await f.pool.query(`SELECT retention_register_inventory_v1($1,'BACKUP',$2,$3,clock_timestamp(),clock_timestamp()+interval '1 hour') item`,[id,randomUUID(),f.ids.seller])).rows[0].item;
  await expect(f.pool.query('SELECT retention_reconcile_inventory_v1($1,$2)',[f.ids.seller,[id]])).rejects.toThrow('INVENTORY_UNVERIFIED');
  await f.pool.query('SELECT retention_observe_inventory_v1($1,$2,false)',[id,row.fence]);
  expect((await f.pool.query('SELECT retention_reconcile_inventory_v1($1,$2) result',[f.ids.seller,[id]])).rows[0].result.verified).toBe(true);
  await expect(f.pool.query('SELECT retention_observe_inventory_v1($1,$2,true)',[id,row.fence])).rejects.toThrow('STALE_INVENTORY_FENCE');
  await expect(f.pool.query(`SELECT retention_register_inventory_v1($1,'BACKUP',$2,$3,clock_timestamp(),clock_timestamp()+interval '31 days')`,[randomUUID(),randomUUID(),f.ids.seller])).rejects.toThrow();
  const object=randomUUID();const repository=new PgRetentionRepository(f.pool);
  const version=(await f.pool.query(`SELECT retention_register_inventory_v1($1,'OBJECT_VERSION',$2,$3,clock_timestamp()-interval '2 days',clock_timestamp()-interval '1 day') item`,[object,randomUUID(),f.ids.seller])).rows[0].item;
  expect((await repository.inventory(f.ids.seller)).verified).toBe(false);
  const present=await repository.observeInventory(object,version.fence,false);
  await expect(repository.reconcileInventory(f.ids.seller,[id,object])).rejects.toThrow('INVENTORY_UNVERIFIED');
  await repository.observeInventory(object,present.fence,true);
  expect((await repository.reconcileInventory(f.ids.seller,[id,object])).verified).toBe(true);
 } finally {await f.close();}
});
test('restore suppression scrubs access, reuses compaction and never restamps the imported event',async()=>{
 const f=await deletionRuntimeFixture({social:true});try {
  for(const command of ['RestoreSuppression.v1','RetentionSweep.v1','RetentionInventory.v1','RetentionRead.v1']) await f.db.c.query(`INSERT INTO "${f.db.schema}_guard".command VALUES($1,$2,'SUBJECT_EFFECT',1)`,[f.role,command]);
  const event=randomUUID();const effective='2025-01-31T12:34:56.123456Z',deadline='2025-07-31T12:34:56.123456Z';
  await f.pool.query('SELECT restore_suppress_v1($1,$2,$3,$4,1)',[f.ids.seller,event,effective,deadline]);
  expect((await f.db.c.query('SELECT count(*)::int n FROM "Session" WHERE user_id=$1',[f.ids.seller])).rows[0].n).toBe(0);
  await f.pool.query('SELECT deletion_acquire_v1($1)',[f.ids.seller]);
  const repo=new PgDeletionRepository(f.pool,{async seal(){return {encrypted_payload:Buffer.from([1]),key_ref:'NON_SECURITY_TEST_DOUBLE'};}});const service=new DeletionService(repo);let d=await repo.read(f.ids.seller);
  for(let n=0;n<100 && d.phase!=='RECONCILING';n++)d=await service.step(d,1);
  await expect(repo.finalize(d,async()=>{})).rejects.toThrow('RESTORE_SUPPRESSION_REQUIRED');
  await f.pool.query('SELECT restore_finish_v1($1,$2,$3,$4)',[d.subject_id,d.run_id,d.fence,d.checkpoint_version]);
  d=await repo.read(f.ids.seller);expect(d.effective_deleted_at).toBe(effective);expect(d.purge_at).toBe(deadline);expect(d.finalization_event_id).toBe(event);
  const expiredId=(await f.db.c.query('SELECT opaque_evidence_id FROM "RetainedEvidence"')).rows[0].opaque_evidence_id;
  await expect(new PgRetentionRepository(f.pool).readCiphertext(f.ids.seller,expiredId)).rejects.toThrow('RETAINED_READ_DENIED');
  const retention=new PgRetentionRepository(f.pool);const backup=randomUUID(),journal=randomUUID();
  const b=await retention.registerInventory({id:backup,kind:'BACKUP',opaque_ref:randomUUID(),subject_id:f.ids.seller,created_at:'2025-07-01T00:00:00.000001Z',expires_at:'2025-07-30T00:00:00.000001Z'});
  let j=await retention.registerInventory({id:journal,kind:'JOURNAL',opaque_ref:randomUUID(),subject_id:f.ids.seller,created_at:effective,expires_at:'2025-08-30T12:34:56.123456Z'});
  await expect(retention.observeInventory(journal,j.fence,true)).rejects.toThrow('JOURNAL_RETIREMENT_BLOCKED');
  j=await retention.observeInventory(journal,j.fence,false);
  await expect(retention.reconcileInventory(f.ids.seller,[backup,journal])).rejects.toThrow('INVENTORY_UNVERIFIED');
  await retention.observeInventory(backup,b.fence,true);
  await expect(retention.reconcileInventory(f.ids.seller,[journal])).rejects.toThrow('INVENTORY_UNVERIFIED');
  await retention.reconcileInventory(f.ids.seller,[backup,journal]);
  expect((await retention.observeInventory(journal,j.fence,true)).status).toBe('DELETED');
  await retention.reconcileInventory(f.ids.seller,[backup,journal]);
  await f.pool.query('SELECT restore_suppress_v1($1,$2,$3,$4,1)',[f.ids.seller,event,effective,deadline]);
  expect(await repo.read(f.ids.seller)).toEqual(d);
  await expect(f.pool.query('SELECT restore_suppress_v1($1,$2,$3,$4,1)',[f.ids.seller,event,'2025-02-01T12:34:56.123456Z',deadline])).rejects.toThrow('RESTORE_EVENT_CONFLICT');
  // Migrator-only second synthetic envelope proves the one-row batch bound.
  await f.db.c.query('ALTER TABLE "RetainedEvidence" DISABLE TRIGGER guard_admit');
  await f.db.c.query('INSERT INTO "RetainedEvidence" SELECT subject_id,evidence_kind,$1,encrypted_payload,key_ref,purge_at FROM "RetainedEvidence"',[randomUUID()]);
  await f.db.c.query('ALTER TABLE "RetainedEvidence" ENABLE TRIGGER guard_admit');
  const before=d;const queueBefore=(await f.db.c.query('SELECT count(*)::int n FROM "PhysicalCleanupQueue"')).rows[0].n;
  const c=await f.pool.connect();try {await c.query('BEGIN');await c.query('SELECT retention_purge_v1($1,$2,$3,$4,1)',[d.subject_id,d.run_id,d.fence,d.checkpoint_version]);await c.query('ROLLBACK');}finally{c.release();}
  expect(await repo.read(f.ids.seller)).toEqual(before);expect((await f.db.c.query('SELECT count(*)::int n FROM "RetainedEvidence"')).rows[0].n).toBe(2);
  expect((await f.db.c.query('SELECT count(*)::int n FROM "PhysicalCleanupQueue"')).rows[0].n).toBe(queueBefore);
  await f.pool.query('SELECT retention_purge_v1($1,$2,$3,$4,1)',[d.subject_id,d.run_id,d.fence,d.checkpoint_version]);
  expect((await repo.read(f.ids.seller)).phase).toBe('DELETED_COMPLETE');
  expect((await f.db.c.query('SELECT count(*)::int n FROM "RetainedEvidence"')).rows[0].n).toBe(1);
  await expect(retention.purge(d,1)).rejects.toThrow('STALE_DELETION_CHECKPOINT');
  d=await repo.read(f.ids.seller);expect(await retention.purge(d,1)).toEqual({removed:1,done:true});
  expect((await repo.read(f.ids.seller)).phase).toBe('PURGED');expect((await repo.read(f.ids.seller)).purge_at).toBe(deadline);
  expect((await f.db.c.query('SELECT count(*)::int n FROM "RetainedEvidence"')).rows[0].n).toBe(0);
  expect((await f.db.c.query('SELECT count(*)::int n FROM "CounterpartAcquisition"')).rows[0].n).toBe(1);
  await expect(new PgRetentionRepository(f.pool).readCiphertext(f.ids.seller,randomUUID())).rejects.toThrow('RETAINED_READ_DENIED');
 } finally {await f.close();}
});
test('multiple expired journals retire across committed interruption and retry without losing verified inventory',async()=>{
 const f=await deletionRuntimeFixture();try {
  for(const command of ['RestoreSuppression.v1','RetentionInventory.v1']) await f.db.c.query(`INSERT INTO "${f.db.schema}_guard".command VALUES($1,$2,'SUBJECT_EFFECT',1)`,[f.role,command]);
  const retention=new PgRetentionRepository(f.pool);
  const event={subject_id:f.ids.seller,event_id:randomUUID(),effective_deleted_at:'2025-01-31T12:34:56.123456Z',purge_at:'2025-07-31T12:34:56.123456Z'};
  await retention.suppressRestore(event,1);
  await f.pool.query('SELECT deletion_acquire_v1($1)',[f.ids.seller]);
  const repo=new PgDeletionRepository(f.pool,{async seal(){return {encrypted_payload:Buffer.from([1]),key_ref:'NON_SECURITY_TEST_DOUBLE'};}});
  const service=new DeletionService(repo);let d=await repo.read(f.ids.seller);
  for(let n=0;n<100 && d.phase!=='RECONCILING';n++)d=await service.step(d,1);
  await retention.finishRestore(d);
  const backup=await retention.registerInventory({id:randomUUID(),kind:'BACKUP',opaque_ref:randomUUID(),subject_id:f.ids.seller,created_at:'2025-07-01T00:00:00.000001Z',expires_at:'2025-07-30T00:00:00.000001Z'});
  const journals=[];
  for(let n=0;n<2;n++) {
   const item=await retention.registerInventory({id:randomUUID(),kind:'JOURNAL',opaque_ref:randomUUID(),subject_id:f.ids.seller,created_at:event.effective_deleted_at,expires_at:'2025-08-30T12:34:56.123456Z'});
   journals.push(await retention.observeInventory(item.id,item.fence,false));
  }
  const ids=[backup.id,...journals.map(j=>j.id)];
  await expect(retention.reconcileInventory(f.ids.seller,ids)).rejects.toThrow('INVENTORY_UNVERIFIED');
  await retention.observeInventory(backup.id,backup.fence,true);
  for(const invalid of [ids.slice(1),[...ids,ids[0]!],[...ids,randomUUID()]]) await expect(retention.reconcileInventory(f.ids.seller,invalid)).rejects.toThrow('INVENTORY_UNVERIFIED');
  await expect(retention.observeInventory(journals[0]!.id,journals[0]!.fence,true)).rejects.toThrow('JOURNAL_RETIREMENT_BLOCKED');
  await retention.reconcileInventory(f.ids.seller,ids);
  const first=await retention.observeInventory(journals[0]!.id,journals[0]!.fence,true);
  expect((await f.db.c.query(`SELECT s.item_count,s.manifest_digest=encode(sha256(convert_to((SELECT jsonb_agg(to_jsonb(i) ORDER BY id)::text FROM "RetentionInventory" i WHERE i.subject_id=s.subject_id),'UTF8')),'hex') exact_digest FROM "RetentionInventorySeal" s WHERE subject_id=$1`,[f.ids.seller])).rows).toEqual([{item_count:3,exact_digest:true}]);
  // Pool calls above each commit. Recovery must not depend on the caller
  // remembering to reconcile between two externally irreversible retirements.
  await expect(retention.observeInventory(first.id,journals[0]!.fence,true)).rejects.toThrow('STALE_INVENTORY_FENCE');
  const second=journals[1]!;
  const beforeRetry=await retention.inventory(f.ids.seller);
  const c=await f.pool.connect();try {
   await c.query('BEGIN');await c.query('SELECT retention_observe_inventory_v1($1,$2,true)',[second.id,second.fence]);await c.query('ROLLBACK');
  }finally{c.release();}
  expect((await retention.inventory(f.ids.seller)).verified).toBe(true);
  expect(await retention.inventory(f.ids.seller)).toEqual(beforeRetry);
  const retired=await retention.observeInventory(second.id,second.fence,true);
  expect(retired.status).toBe('DELETED');expect(BigInt(retired.fence)).toBe(BigInt(second.fence)+1n);
  const inventory=await retention.inventory(f.ids.seller);
  expect(inventory.verified).toBe(true);expect(inventory.items).toHaveLength(3);
  expect(inventory.items.every(item=>item.status==='DELETED' && item.observed_deleted_at!==null)).toBe(true);
  await expect(retention.observeInventory(retired.id,second.fence,true)).rejects.toThrow('STALE_INVENTORY_FENCE');
  for(const sql of ['SELECT * FROM "RetentionInventorySeal"','UPDATE "RetentionInventory" SET status=\'DELETED\'','DELETE FROM "RetentionInventorySeal"']) await expect(f.pool.query(sql)).rejects.toMatchObject({code:'42501'});
 }finally{await f.close();}
});
test('journal retries are bounded, quarantine is terminal and LOGIN cannot access private executor',async()=>{
 const f=await fixture();try {
  for(const sql of ["SELECT retention_enter_v1(gen_random_uuid(),'RETENTION_JOURNAL')","SELECT deletion_write_v1('FinalizationJournalEvent',NULL,'{}')",'SELECT * FROM "RetentionInventory"','DELETE FROM "RetainedEvidence"','UPDATE "RetentionReadAudit" SET read_at=clock_timestamp()']) await expect(f.pool.query(sql)).rejects.toMatchObject({code:'42501'});
  await expect(f.pool.query('SELECT retention_claim_journal_v1(101)')).rejects.toThrow('INVALID_BATCH_LIMIT');
  for(let n=1;n<=5;n++) {
   // Migrator fixture clock advancement only; no runtime DML/trigger bypass.
   await f.db.c.query('ALTER TABLE "FinalizationJournalEvent" DISABLE TRIGGER guard_admit');await f.db.c.query('ALTER TABLE "FinalizationJournalEvent" DISABLE TRIGGER immutable_evidence');
   await f.db.c.query('UPDATE "FinalizationJournalEvent" SET next_attempt=clock_timestamp()-interval \'1 second\'');
   await f.db.c.query('ALTER TABLE "FinalizationJournalEvent" ENABLE TRIGGER immutable_evidence');await f.db.c.query('ALTER TABLE "FinalizationJournalEvent" ENABLE TRIGGER guard_admit');
   const job=(await f.pool.query('SELECT retention_claim_journal_v1(1) jobs')).rows[0].jobs[0];expect(job.attempts).toBe(n);expect(job.fence).toBe(String(n));
   await f.pool.query('SELECT retention_ack_journal_v1($1,$2,$3,$4,$5,false,\'TRANSIENT\')',[job.event_id,job.run_id,job.fence,job.effective_deleted_at,job.purge_at]);
  }
  expect((await f.pool.query('SELECT retention_journal_v1($1) event',[f.d.finalization_event_id])).rows[0].event.status).toBe('QUARANTINED');
  expect((await f.pool.query('SELECT retention_claim_journal_v1(1) jobs')).rows[0].jobs).toEqual([]);
 } finally {await f.close();}
});
test('journal expired claim recovery increments fence and excludes overlapping deliveries',async()=>{
 const f=await fixture();try {
  const retention=new PgRetentionRepository(f.pool);const first=(await retention.claimJournal(1))[0]!;
  expect(await retention.claimJournal(1)).toEqual([]);
  // Migrator-only lease expiry; runtime has no direct journal DML privilege.
  for(const trigger of ['guard_admit','immutable_evidence']) await f.db.c.query(`ALTER TABLE "FinalizationJournalEvent" DISABLE TRIGGER ${trigger}`);
  await f.db.c.query('UPDATE "FinalizationJournalEvent" SET lease_until=clock_timestamp()-interval \'1 second\'');
  for(const trigger of ['guard_admit','immutable_evidence']) await f.db.c.query(`ALTER TABLE "FinalizationJournalEvent" ENABLE TRIGGER ${trigger}`);
  const second=(await retention.claimJournal(1))[0]!;
  expect(BigInt(second.fence)).toBe(BigInt(first.fence)+1n);expect(second.run_id).not.toBe(first.run_id);
  expect([second.event_id,second.effective_deleted_at,second.purge_at]).toEqual([first.event_id,first.effective_deleted_at,first.purge_at]);
  await expect(retention.acknowledgeJournal(first,true)).rejects.toThrow('STALE_JOURNAL_FENCE');
  await retention.acknowledgeJournal(second,true);await retention.acknowledgeJournal(second,true);
  expect((await retention.journal(first.event_id))?.status).toBe('DELIVERED');
 }finally{await f.close();}
});
test('abandoned staging is bounded, fenced, transactional and leaves subject quarantined without completion',async()=>{
 const f=await deletionRuntimeFixture();try {
  await f.db.c.query(`INSERT INTO "${f.db.schema}_guard".command VALUES($1,'RetentionSweep.v1','SUBJECT_EFFECT',1)`,[f.role]);
  await f.pool.query('SELECT request_deletion_v1($1,$2)',[f.ids.seller,f.sid]);await f.pool.query('SELECT deletion_acquire_v1($1)',[f.ids.seller]);
  const repo=new PgDeletionRepository(f.pool,{async seal(){return {encrypted_payload:Buffer.from([1]),key_ref:'NON_SECURITY_TEST_DOUBLE'};}});const svc=new DeletionService(repo);let d=await repo.read(f.ids.seller);
  d=await svc.step(d,1);d=await svc.step(d,1);
  const args=()=>[d.subject_id,d.run_id,d.fence,d.checkpoint_version];
  await expect(f.pool.query('SELECT retention_abandon_staging_v1($1,$2,$3,$4,1)',args())).rejects.toThrow('STAGING_NOT_ABANDONED');
  await f.pool.query('SELECT deletion_failure_v1($1,$2,$3,$4,\'INVARIANT_FAILURE\')',args());d=await repo.read(f.ids.seller);
  // Migrator-only age/lease setup. All admission gates restored before LOGIN.
  for(const t of ['DeletionRecord','DeletionEnvelope']) await f.db.c.query(`ALTER TABLE "${t}" DISABLE TRIGGER guard_admit`);
  await f.db.c.query('ALTER TABLE "DeletionEnvelope" DISABLE TRIGGER immutable_evidence');
  await f.db.c.query('UPDATE "DeletionRecord" SET lease_until=clock_timestamp()-interval \'1 second\'');await f.db.c.query('UPDATE "DeletionEnvelope" SET created_at=clock_timestamp()-interval \'2 hours\'');
  await f.db.c.query('ALTER TABLE "DeletionEnvelope" ENABLE TRIGGER immutable_evidence');for(const t of ['DeletionRecord','DeletionEnvelope']) await f.db.c.query(`ALTER TABLE "${t}" ENABLE TRIGGER guard_admit`);
  const c=await f.pool.connect();try {await c.query('BEGIN');await c.query('SELECT retention_abandon_staging_v1($1,$2,$3,$4,1)',args());await c.query('ROLLBACK');}finally{c.release();}
  expect((await f.db.c.query('SELECT count(*)::int n FROM "DeletionEnvelope"')).rows[0].n).toBe(1);
  expect((await f.pool.query('SELECT retention_abandon_staging_v1($1,$2,$3,$4,1) result',args())).rows[0].result.removed).toBe(1);
  await expect(f.pool.query('SELECT retention_abandon_staging_v1($1,$2,$3,$4,1)',args())).rejects.toThrow('STALE_DELETION_CHECKPOINT');
  d=await repo.read(f.ids.seller);expect(d.failure_status).toBe('QUARANTINED');expect(d.effective_deleted_at).toBeNull();expect(d.purge_at).toBeNull();
  expect((await f.pool.query('SELECT retention_abandon_staging_v1($1,$2,$3,$4,1) result',args())).rows[0].result.removed).toBe(0);
 } finally {await f.close();}
});
test('sealed restore with pending truth disables access but cannot bypass ordinary pending/reconciliation gates',async()=>{
 const f=await deletionRuntimeFixture({pending:true});try {
  await f.db.c.query(`INSERT INTO "${f.db.schema}_guard".command VALUES($1,'RestoreSuppression.v1','SUBJECT_EFFECT',1)`,[f.role]);
  const retention=new PgRetentionRepository(f.pool);
  const event={subject_id:f.ids.seller,event_id:randomUUID(),effective_deleted_at:'2025-01-31T12:34:56.123456Z',purge_at:'2025-07-31T12:34:56.123456Z'};
  await retention.suppressRestore(event,1);await f.pool.query('SELECT deletion_acquire_v1($1)',[f.ids.seller]);
  const repo=new PgDeletionRepository(f.pool);const d=await repo.read(f.ids.seller);
  await expect(repo.disable(d)).rejects.toThrow('DELETION_PENDING');
  await expect(retention.finishRestore(d)).rejects.toThrow('STALE_DELETION_CHECKPOINT');
  expect(await repo.read(f.ids.seller)).toEqual(d);expect(d.effective_deleted_at).toBeNull();expect(d.purge_at).toBeNull();
  expect((await f.db.c.query('SELECT count(*)::int n FROM "Session" WHERE user_id=$1',[f.ids.seller])).rows[0].n).toBe(0);
  expect((await f.db.c.query('SELECT status FROM "Reservation"')).rows).toEqual([{status:'PENDING'}]);
  expect((await f.db.c.query('SELECT status FROM "RestoreSuppression"')).rows).toEqual([{status:'SCRUBBING'}]);
 }finally{await f.close();}
});
