import { randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import { database, seed } from '../schema/fixtures';
import { completionFixture } from '../schema/completion-fixture';

// Synthetic migrator fixtures: NON-SECURITY envelope bytes, not encryption proof.
async function fixture(role: 'seller'|'buyer') {
 const db=await database();const ids=await seed(db.c);const sid=randomUUID();
 await db.c.query('BEGIN');await completionFixture(db.c,ids);await db.c.query('COMMIT');
 const subject=ids[role];const login=(await db.c.query('SELECT session_user login')).rows[0].login;
 await db.c.query(`INSERT INTO "${db.schema}_guard".command VALUES($1,'DeletionStep.v1','SUBJECT_EFFECT',1)`,[login]);
 await db.c.query('INSERT INTO "Session" VALUES($1,$2,$3,clock_timestamp()+interval \'1 hour\',NULL)',[sid,subject,randomUUID()]);
 await db.c.query('SELECT request_deletion_v1($1,$2)',[subject,sid]);
 for(const {tablename} of (await db.c.query('SELECT tablename FROM pg_tables WHERE schemaname=$1 AND tablename<>\'ProviderApproval\'',[db.schema])).rows) await db.c.query(`ALTER TABLE "${tablename}" ENABLE TRIGGER guard_admit`);
 const lease=(await db.c.query('SELECT * FROM claim_subject_v1($1,60)',[subject])).rows[0];
 await db.c.query('SELECT deletion_disable_v1($1,$2,$3,0)',[subject,lease.run_id,lease.fence]);
 return {db,ids,subject,lease};
}
test.each(['seller','buyer'] as const)('closed terminal compaction preserves independent %s counterpart truth',async role=>{
 const f=await fixture(role);const {db,ids,subject,lease}=f;
 try {
  const evidence=(await db.c.query('SELECT deletion_evidence_v1($1,$2,$3,1,1) evidence',[subject,lease.run_id,lease.fence])).rows[0].evidence;
  expect(evidence).toHaveLength(1);
  const envelopes=evidence.map((e: {digest:string})=>({digest:e.digest,opaque_evidence_id:randomUUID(),key_ref:'NON_SECURITY_TEST_DOUBLE',ciphertext:'01'}));
  await db.c.query('SELECT deletion_project_v1($1,$2,$3,1,1,$4::jsonb)',[subject,lease.run_id,lease.fence,JSON.stringify(envelopes)]);
  expect((await db.c.query('SELECT count(*)::int n FROM "Reservation" WHERE id=$1',[ids.reservation])).rows[0].n).toBe(0);
  expect((await db.c.query('SELECT count(*)::int n FROM "Transfer"')).rows[0].n).toBe(0);
  expect((await db.c.query('SELECT owner_id,role FROM "CounterpartBusiness"')).rows).toEqual([{owner_id:ids[role==='seller'?'buyer':'seller'],role:role==='seller'?'BUYER':'SELLER'}]);
  if(role==='seller') expect((await db.c.query('SELECT source_tx_id,quantity FROM "Lot" WHERE user_id=$1',[ids.buyer])).rows).toEqual([{source_tx_id:null,quantity:2}]);
  else expect((await db.c.query('SELECT transfer_id,reservation_id,proceeds_cents::text,cost_cents::text FROM "LedgerEntry" WHERE user_id=$1',[ids.seller])).rows).toEqual([{transfer_id:null,reservation_id:null,proceeds_cents:'300',cost_cents:'200'}]);
  expect((await db.c.query('SELECT phase,checkpoint_version::text FROM "DeletionRecord"')).rows).toEqual([{phase:'PROJECTING',checkpoint_version:'2'}]);
  for(let n=0;n<30;n++) {
   const d=(await db.c.query('SELECT * FROM "DeletionRecord"')).rows[0];
   if(d.phase==='RECONCILING') break;
   await db.c.query('SELECT deletion_cleanup_v1($1,$2,$3,$4,1)',[subject,lease.run_id,lease.fence,d.checkpoint_version]);
  }
  expect((await db.c.query('SELECT phase FROM "DeletionRecord"')).rows).toEqual([{phase:'RECONCILING'}]);
  await db.c.query('BEGIN');
  const proposal=(await db.c.query('SELECT deletion_propose_v1($1,$2,$3,(SELECT checkpoint_version FROM "DeletionRecord" WHERE subject_id=$1)) proposal',[subject,lease.run_id,lease.fence])).rows[0].proposal;
  expect(proposal.subject_id).toBe(subject);
  expect(proposal.key_refs).toEqual(['NON_SECURITY_TEST_DOUBLE']);
  await db.c.query('SELECT deletion_finalize_v1($1,$2)',[subject,proposal.event_id]);
  await db.c.query('COMMIT');
  expect((await db.c.query('SELECT phase,finalization_event_id FROM "DeletionRecord"')).rows).toEqual([{phase:'DELETED_COMPLETE',finalization_event_id:proposal.event_id}]);
  expect((await db.c.query('SELECT count(*)::int n FROM "DeletionEnvelope"')).rows[0].n).toBe(0);
  expect((await db.c.query('SELECT count(*)::int n FROM "RetainedEvidence" WHERE purge_at=(SELECT purge_at FROM "DeletionRecord")')).rows[0].n).toBe(1);
  for(const table of ['Session','AuthToken','Lot']) expect((await db.c.query(`SELECT count(*)::int n FROM "${table}" WHERE ${table==='Lot'?'user_id':'user_id'}=$1`,[subject])).rows[0].n).toBe(0);
  await expect(db.c.query('SELECT deletion_project_v1($1,$2,$3,1,1,$4::jsonb)',[subject,lease.run_id,lease.fence,JSON.stringify(envelopes)])).rejects.toThrow('STALE_DELETION_CHECKPOINT');
 } finally {await db.close();}
});
test('missing envelope rolls back projection and checkpoint atomically',async()=>{
 const {db,subject,lease}=await fixture('seller');
 try {
  await expect(db.c.query('SELECT deletion_project_v1($1,$2,$3,1,1,\'[]\'::jsonb)',[subject,lease.run_id,lease.fence])).rejects.toThrow('ENVELOPE_REQUIRED');
  expect((await db.c.query('SELECT checkpoint_version::text FROM "DeletionRecord"')).rows[0].checkpoint_version).toBe('1');
  expect((await db.c.query('SELECT count(*)::int n FROM "Transfer"')).rows[0].n).toBe(1);
 } finally {await db.close();}
});
