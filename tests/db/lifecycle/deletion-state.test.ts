import { randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import { database, seed } from '../schema/fixtures';
// Migrator fixtures exercise SQL recipes directly. Restricted LOGIN coverage is
// separate; no real encryption or destruction is represented by these tests.
test.each(['seller','buyer'] as const)('deletion request stays REQUESTED with no clock when pending as %s',async role=>{
 const db=await database();const ids=await seed(db.c);const subject=ids[role],session=randomUUID();
 try {
  await db.c.query('INSERT INTO "Session" VALUES($1,$2,$3,clock_timestamp()+interval \'1 hour\',NULL)',[session,subject,randomUUID()]);
  await db.c.query('SELECT request_deletion_v1($1,$2)',[subject,session]);
  const row=(await db.c.query('SELECT phase,effective_deleted_at,purge_at FROM "DeletionRecord" WHERE subject_id=$1',[subject])).rows[0];
  expect(row).toEqual({phase:'REQUESTED',effective_deleted_at:null,purge_at:null});
  expect((await db.c.query('SELECT disabled_at FROM "User" WHERE id=$1',[subject])).rows[0].disabled_at).toBeNull();
 } finally {await db.close();}
});
test('request cannot be authenticated by another user session',async()=>{
 const db=await database();const ids=await seed(db.c);const session=randomUUID();
 try {
  await db.c.query('INSERT INTO "Session" VALUES($1,$2,$3,clock_timestamp()+interval \'1 hour\',NULL)',[session,ids.buyer,randomUUID()]);
  await expect(db.c.query('SELECT request_deletion_v1($1,$2)',[ids.seller,session])).rejects.toThrow();
  expect((await db.c.query('SELECT count(*)::int n FROM "DeletionRecord"')).rows[0].n).toBe(0);
 } finally {await db.close();}
});

test('closed disable rejects pending role under a real held subject lease',async()=>{
 const db=await database();const ids=await seed(db.c);const sid=randomUUID();
 try {
  const login=(await db.c.query('SELECT session_user login')).rows[0].login;
  await db.c.query(`INSERT INTO "${db.schema}_guard".command VALUES($1,'DeletionStep.v1','SUBJECT_EFFECT',1)`,[login]);
  await db.c.query('INSERT INTO "Session" VALUES($1,$2,$3,clock_timestamp()+interval \'1 hour\',NULL)',[sid,ids.buyer,randomUUID()]);
  await db.c.query('SELECT request_deletion_v1($1,$2)',[ids.buyer,sid]);
  await db.c.query('ALTER TABLE "DeletionRecord" ENABLE TRIGGER guard_admit');
  const lease=(await db.c.query('SELECT * FROM claim_subject_v1($1,60)',[ids.buyer])).rows[0];
  await expect(db.c.query('SELECT deletion_disable_v1($1,$2,$3,0)',[ids.buyer,lease.run_id,lease.fence])).rejects.toThrow('DELETION_PENDING');
  expect((await db.c.query('SELECT phase FROM "DeletionRecord"')).rows).toEqual([{phase:'REQUESTED'}]);
 } finally {await db.close();}
});

test('closed disable removes identifying auth fields and publishes no completion clock',async()=>{
 const db=await database();const subject=randomUUID(),sid=randomUUID();
 try {
  const login=(await db.c.query('SELECT session_user login')).rows[0].login;
  await db.c.query(`INSERT INTO "${db.schema}_guard".command VALUES($1,'DeletionStep.v1','SUBJECT_EFFECT',1)`,[login]);
  await db.c.query(`INSERT INTO "User"(id,email_norm,password_hash,auth_provider) VALUES($1,'synthetic@example.invalid','synthetic-hash','password')`,[subject]);
  await db.c.query('INSERT INTO "Session" VALUES($1,$2,$3,clock_timestamp()+interval \'1 hour\',NULL)',[sid,subject,randomUUID()]);
  await db.c.query('SELECT request_deletion_v1($1,$2)',[subject,sid]);
  await db.c.query('ALTER TABLE "DeletionRecord" ENABLE TRIGGER guard_admit');
  const lease=(await db.c.query('SELECT * FROM claim_subject_v1($1,60)',[subject])).rows[0];
  await db.c.query('SELECT deletion_disable_v1($1,$2,$3,0)',[subject,lease.run_id,lease.fence]);
  expect((await db.c.query('SELECT count(*)::int n FROM "Session" WHERE user_id=$1',[subject])).rows[0].n).toBe(0);
  expect((await db.c.query('SELECT count(*)::int n FROM "AuthToken" WHERE user_id=$1',[subject])).rows[0].n).toBe(0);
  expect((await db.c.query('SELECT disabled_at IS NOT NULL disabled,email_norm,password_hash,auth_provider FROM "User" WHERE id=$1',[subject])).rows).toEqual([{disabled:true,email_norm:null,password_hash:null,auth_provider:null}]);
  expect((await db.c.query('SELECT phase,effective_deleted_at,purge_at,checkpoint_version::text FROM "DeletionRecord"')).rows).toEqual([{phase:'ACCESS_DISABLED',effective_deleted_at:null,purge_at:null,checkpoint_version:'1'}]);
  await expect(db.c.query('SELECT deletion_disable_v1($1,$2,$3,0)',[subject,lease.run_id,lease.fence])).rejects.toThrow('STALE_DELETION_CHECKPOINT');
 } finally {await db.close();}
});
