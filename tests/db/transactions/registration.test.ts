import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
vi.mock("server-only",()=>({}));
import { runtimeFixture } from "./runtime-fixture";
import { provisionGuardOwner } from "../../../prisma/provision-guard-owner";
import { denyClone,saveScopeDenials,type ScopeDenial } from './scope-denial';

async function fixture() {
  const f=await runtimeFixture();
  try {
    await f.db.c.query('BEGIN');
    await f.db.c.query(`INSERT INTO "${f.db.schema}_guard".command VALUES($1,'RegisterFixture.v1','AUTH_REGISTER',1)`,[f.role]);
    await f.db.c.query(`GRANT INSERT ON "Session","AuthToken","UserProfile","ShareSetting","PreferredGame" TO "${f.role}"`);
    await f.db.c.query(`GRANT SELECT ON "AuthToken","UserProfile","ShareSetting","PreferredGame" TO "${f.role}"`);
    await f.db.c.query('COMMIT');
    return f;
  }catch(e){await f.db.c.query('ROLLBACK');await f.close();throw e;}
}
type Fixture=Awaited<ReturnType<typeof fixture>>;
function plan(email=`${randomUUID()}@example.invalid`,google:string|null=null,id=randomUUID()) {
  return {id,email,google,session:randomUUID(),token:randomUUID(),receipt:randomUUID(),key:randomUUID()};
}
type Plan=ReturnType<typeof plan>;
async function enter(f:Fixture,p:Plan,c=f.a) {
  return c.query('SELECT enter_registration_v1($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) principal',['RegisterFixture.v1',p.id,p.email,p.google,p.google?'google':'password',p.google?null:'server-validated-password-hash',p.session,p.token,p.key,'d'.repeat(64),p.receipt]);
}
async function effect(f:Fixture,p:Plan,c=f.a) {
  await c.query('SELECT prepare_registration_v1()');
  await c.query('INSERT INTO "Session" VALUES($1,$2,$3,now()+interval \'1 hour\',NULL)',[p.session,p.id,randomUUID()]);
  await c.query('INSERT INTO "AuthToken" VALUES($1,$2,\'VERIFY\',$3,now()+interval \'1 hour\',NULL)',[p.token,p.id,randomUUID()]);
  await c.query('INSERT INTO "UserProfile"(user_id,display_name) VALUES($1,\'Fixture\')',[p.id]);
  await c.query('INSERT INTO "ShareSetting"(user_id) VALUES($1)',[p.id]);
  await c.query('INSERT INTO "PreferredGame"(user_id) VALUES($1)',[p.id]);
  await c.query('INSERT INTO "MutationReceipt"(id,principal_id,command,client_key,payload_hash,resource_kind,resource_id,result_version,outcome) SELECT $1,id,\'RegisterFixture.v1\',$2,$3,\'User\',$4,0,\'REGISTERED\' FROM "MutationPrincipal" WHERE user_id=$4',[p.receipt,p.key,'d'.repeat(64),p.id]);
}
async function finish(f:Fixture,p:Plan,c=f.a) {await c.query('SELECT seal_registration_v1($1)',[p.receipt]);}

it('AUTH_REGISTER six declared inserts deny existing foreign parents or copied receipt and preserve canonical registration',async()=>{
  const f=await fixture(),p=plan(),evidence:ScopeDenial[]=[];try {
    await f.a.query('BEGIN');await enter(f,p);await effect(f,p);
    const q=async(sql:string,args:unknown[]=[])=>f.a.query(sql,args);
    expect((await f.a.query('SELECT count(*)::int n FROM "User" WHERE id=$1',[f.ids.seller])).rows[0].n).toBe(1);
    for(const table of ['Session','AuthToken','UserProfile','ShareSetting','PreferredGame'])evidence.push(await denyClone(q,'AUTH_REGISTER',table,'user_id=$1::uuid',[p.id],{user_id:f.ids.seller},'auth scope denied'));
    evidence.push(await denyClone(q,'AUTH_REGISTER','MutationReceipt','id=$1::uuid',[p.receipt],{id:randomUUID()},'mutation scope denied'));
    await finish(f,p);await f.a.query('COMMIT');expect(evidence).toHaveLength(6);
    expect((await f.a.query('SELECT count(*)::int n FROM "Session" WHERE user_id=$1',[p.id])).rows[0].n).toBe(1);
    await saveScopeDenials(f.db.schema,evidence);
  }finally{await f.a.query('ROLLBACK');await f.close();}
});

it('restricted LOGIN registration seals exact new subject, private defaults and no stock; duplicate replay is not a login',async()=>{
  const f=await fixture(),p=plan();try {
    await f.a.query('BEGIN');await enter(f,p);await effect(f,p);await finish(f,p);await f.a.query('COMMIT');
    expect((await f.db.c.query('SELECT id,email_norm,operator,disabled_at FROM "User" WHERE id=$1',[p.id])).rows).toEqual([{id:p.id,email_norm:p.email,operator:false,disabled_at:null}]);
    expect((await f.a.query('SELECT profile_public,inventory_public FROM "ShareSetting" WHERE user_id=$1',[p.id])).rows).toEqual([{profile_public:false,inventory_public:false}]);
    expect((await f.a.query('SELECT count(*)::int n FROM "StockVersion" WHERE user_id=$1',[p.id])).rows[0].n).toBe(0);
    await expect(enter(f,p)).rejects.toMatchObject({code:'23505',message:'registration conflict'});
    expect((await f.a.query('SELECT count(*)::int n FROM "Session" WHERE user_id=$1',[p.id])).rows[0].n).toBe(1);
  }finally{await f.a.query('ROLLBACK');await f.close();}
});
it.each(['omitted-seal','error','early-immediate'])('registration %s rolls back User, auth, principal, receipt and bootstrap facts',async(mode)=>{
  const f=await fixture(),p=plan();try {
    await f.a.query('BEGIN');await enter(f,p);await effect(f,p);
    if(mode==='omitted-seal') await expect(f.a.query('COMMIT')).rejects.toMatchObject({code:'42501'});
    else if(mode==='early-immediate') {await expect(f.a.query('SET CONSTRAINTS ALL IMMEDIATE')).rejects.toMatchObject({code:'42501'});await f.a.query('ROLLBACK');}
    else {await expect(f.a.query('SELECT 1/0')).rejects.toMatchObject({code:'22012'});await f.a.query('ROLLBACK');}
    for(const table of ['User','Session','AuthToken','MutationPrincipal','MutationReceipt']) {
      const column=table==='User'?'id':table==='MutationReceipt'?'resource_id':'user_id';
      expect((await f.db.c.query(`SELECT count(*)::int n FROM "${table}" WHERE ${column}=$1`,[p.id])).rows[0].n).toBe(0);
    }
    expect((await f.db.c.query(`SELECT count(*)::int n FROM "${f.db.schema}_guard".ticket`)).rows[0].n).toBe(0);
  }finally{await f.a.query('ROLLBACK');await f.close();}
});
it('registration denies identity mutation/operator/foreign subordinate subjects and undeclared IDs at the gate',async()=>{
  const f=await fixture(),p=plan();try {
    await f.db.c.query(`GRANT UPDATE ON "User" TO "${f.role}"`);
    await f.a.query('BEGIN');await enter(f,p);
    await f.a.query('SAVEPOINT pre');
    await expect(f.a.query('INSERT INTO "Session" VALUES($1,$2,$3,now()+interval \'1 hour\',NULL)',[p.session,p.id,'premature'])).rejects.toMatchObject({code:'42501'});
    await f.a.query('ROLLBACK TO pre');await f.a.query('SELECT prepare_registration_v1()');
    for(const [sql,args] of [
      ['UPDATE "User" SET operator=true WHERE id=$1',[p.id]],
      ['UPDATE "User" SET email_norm=\'different@example.invalid\' WHERE id=$1',[p.id]],
      ['INSERT INTO "Session" VALUES($1,$2,$3,now()+interval \'1 hour\',NULL)',[randomUUID(),p.id,'wrong-id']],
      ['INSERT INTO "Session" VALUES($1,$2,$3,now()+interval \'1 hour\',NULL)',[p.session,f.ids.seller,'foreign']],
      ['INSERT INTO "ShareSetting"(user_id,profile_public) VALUES($1,true)',[p.id]],
    ] as [string,unknown[]][]) {
      await f.a.query('SAVEPOINT deny');await expect(f.a.query(sql,args)).rejects.toMatchObject({code:'42501'});await f.a.query('ROLLBACK TO deny');
    }
    await f.a.query('ROLLBACK');
    for(const bad of [{...p,email:'NotCanonical@example.invalid'},{...p,email:' x@example.invalid'},{...p,google:' '},{...p,email:null,google:null}]) await expect(enter(f,bad as Plan)).rejects.toMatchObject({code:'42501'});
  }finally{await f.a.query('ROLLBACK');await f.close();}
});
it.each(['email','google','uuid'])('concurrent duplicate %s serializes pre-User then loser aborts generically',async(kind)=>{
  const f=await fixture(),a=plan(undefined,kind==='google'?'opaque-google-sub':null);
  const b=plan(kind==='email'?a.email:undefined,kind==='google'?a.google:null,kind==='uuid'?a.id:undefined);
  try {
    await f.a.query('BEGIN');await enter(f,a);
    await f.b.query('BEGIN');const pid=(await f.b.query('SELECT pg_backend_pid() pid')).rows[0].pid;
    const waiting=enter(f,b,f.b).then(()=>null,e=>e);
    let blocked=false;
    for(let n=0;n<100;n++){const r=await f.db.c.query('SELECT cardinality(pg_blocking_pids($1))>0 blocked',[pid]);if(r.rows[0].blocked){blocked=true;break;}await new Promise(r=>setTimeout(r,10));}
    expect(blocked).toBe(true);
    await effect(f,a);await finish(f,a);await f.a.query('COMMIT');
    expect(await waiting).toMatchObject({code:'23505',message:'registration conflict'});await f.b.query('ROLLBACK');
    expect((await f.db.c.query('SELECT count(*)::int n FROM "User" WHERE id=ANY($1::uuid[])',[[a.id,b.id]])).rows[0].n).toBe(1);
  }finally{await f.a.query('ROLLBACK');await f.b.query('ROLLBACK');await f.close();}
});

it('registration savepoints roll phase, effects, receipt and User scope back with their locks',async()=>{
  const f=await fixture(),p=plan();try {
    await f.a.query('BEGIN');await f.a.query('SAVEPOINT before_entry');await enter(f,p);
    await f.a.query('ROLLBACK TO before_entry');
    expect((await f.a.query('SELECT count(*)::int n FROM "User" WHERE id=$1',[p.id])).rows[0].n).toBe(0);
    await enter(f,p);await f.a.query('SAVEPOINT after_auth');await effect(f,p);await finish(f,p);
    await f.a.query('ROLLBACK TO after_auth');
    await expect(f.a.query('COMMIT')).rejects.toMatchObject({code:'42501'});
    expect((await f.db.c.query('SELECT count(*)::int n FROM "User" WHERE id=$1',[p.id])).rows[0].n).toBe(0);
    await f.a.query('BEGIN');await enter(f,p);await effect(f,p);await f.a.query('SAVEPOINT before_seal');await finish(f,p);
    await f.a.query('SET CONSTRAINTS ALL DEFERRED');await f.a.query('SAVEPOINT denied');
    await expect(f.a.query('INSERT INTO "PreferredGame"(user_id) VALUES($1)',[p.id])).rejects.toMatchObject({code:'42501'});
    await f.a.query('ROLLBACK TO denied');await f.a.query('ROLLBACK TO before_seal');await finish(f,p);await f.a.query('COMMIT');
  }finally{await f.a.query('ROLLBACK');await f.close();}
});

it('registration isolation, JOB exclusion and private identity/helper ACL drift fail closed',async()=>{
  const f=await fixture(),p=plan();try {
    for(const isolation of ['READ UNCOMMITTED','REPEATABLE READ','SERIALIZABLE']) {
      await f.a.query(`BEGIN ISOLATION LEVEL ${isolation}`);await f.a.query('SELECT 1');
      await expect(enter(f,p)).rejects.toMatchObject({code:'0A000'});await f.a.query('ROLLBACK');
    }
    await f.a.query('BEGIN');await f.a.query('SELECT * FROM claim_job_v1($1,$2,60)',['auto-transfer',f.ids.reservation]);
    await expect(enter(f,p)).rejects.toMatchObject({code:'42501'});await f.a.query('ROLLBACK');
    await expect(f.a.query('SELECT lock_identity_keys_v1(NULL,NULL,NULL,NULL,$1)',[p.id])).rejects.toMatchObject({code:'42501'});
    await f.db.c.query(`GRANT EXECUTE ON FUNCTION lock_identity_keys_v1(text,text,text,text,uuid) TO "${f.role}"`);
    await expect(provisionGuardOwner(f.db.c,f.db.schema,f.guard)).rejects.toThrow('GUARD_FUNCTION_DRIFT');
    await f.db.c.query(`REVOKE EXECUTE ON FUNCTION lock_identity_keys_v1(text,text,text,text,uuid) FROM "${f.role}"`);
    await f.db.c.query(`GRANT EXECUTE ON FUNCTION "${f.db.schema}_guard".auth_admit_v1() TO "${f.role}"`);
    await expect(provisionGuardOwner(f.db.c,f.db.schema,f.guard)).rejects.toThrow('GUARD_PRIVATE_FUNCTION_DRIFT');
    await f.db.c.query(`REVOKE EXECUTE ON FUNCTION "${f.db.schema}_guard".auth_admit_v1() FROM "${f.role}"`);
    await provisionGuardOwner(f.db.c,f.db.schema,f.guard);
  }finally{await f.a.query('ROLLBACK');await f.close();}
});
