import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { spawnSync, spawn } from 'node:child_process';
import pg from 'pg';
import { provision, roles, authCommands, socialCommands } from './provision';
import { acceptedMigrations, assertAcceptedMigrationHistory } from './migration-history';
import { AuthService } from '../../src/server/auth/service';
import { createPoolQueryable } from '../../src/server/auth/runtime';
import { handleLogout, handlePasswordLogin, handlePasswordResetRequest } from '../../src/server/auth/http';
import { hashOpaqueToken } from '../../src/server/auth/token';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../src/server/generated/prisma/client';
import { handleInventoryRequest, type InventoryAction } from '../../src/server/inventory/http';
import { InventoryService } from '../../src/server/inventory/service';
import { resolveInventoryActor } from '../../src/server/inventory/runtime';
import { handleListingsRequest } from '../../src/server/listings/http';
import { ListingsService } from '../../src/server/listings/service';
import { resolveListingsActor } from '../../src/server/listings/runtime';
import { handleMessagesRequest } from '../../src/server/messages/http';
import { resolveMessagesActor } from '../../src/server/messages/runtime';
import { MessagesService } from '../../src/server/messages/service';
import { handleModerationRequest } from '../../src/server/moderation/http';
import { resolveModerationActor } from '../../src/server/moderation/runtime';
import { ModerationService } from '../../src/server/moderation/service';
import { handleTrustRequest } from '../../src/server/trust/http';
import { resolveTrustActor } from '../../src/server/trust/runtime';
import { TrustService } from '../../src/server/trust/service';
import { SharingReader } from '../../src/server/sharing/service';
import { ExportService } from '../../src/server/exports/service';
import { ThreadSchema, ThreadSummarySchema, ReportSchema, ReferenceSchema } from '../../src/contracts/social';

const base=process.env.TEST_DATABASE_URL!;
if(process.env.CARDALOG_DISPOSABLE_DB!=='1'||!new URL(base).pathname.endsWith('_test')) throw new Error('DISPOSABLE_DB_REQUIRED');
// The disposable probe never performs a real provider fetch, even if operator
// approval configuration exists in the invoking shell.
const env={...process.env,POC_INIT_ADMIN:'true',PRISMA_DATABASE_URL:base,POC_WEB_PASSWORD:randomBytes(32).toString('hex'),POC_WORKER_PASSWORD:randomBytes(32).toString('hex'),POC_DEMO_CATALOGUE:'true',TCGCSV_ENABLED_GAMES:'',TCGCSV_APPROVAL_REFERENCE:''};
const init=()=>{
  const result=spawnSync(process.execPath,['--conditions=react-server','--import','tsx','ops/poc/init.ts'],{env,encoding:'utf8'});
  if(result.status!==0) throw new Error(`INIT_FAILED: ${result.stderr}`);
};
init();
const admin=new pg.Client({connectionString:base});await admin.connect();await admin.query('SET search_path TO cardalog_poc');
const webUrl=new URL(base);webUrl.username=roles.web;webUrl.password=env.POC_WEB_PASSWORD;
const workerUrl=new URL(base);workerUrl.username=roles.worker;workerUrl.password=env.POC_WORKER_PASSWORD;
const pool=new pg.Pool({connectionString:webUrl.toString()});
const runtime=new PrismaClient({adapter:new PrismaPg({connectionString:webUrl.toString()})});
const workerDb=new pg.Client({connectionString:workerUrl.toString()});await workerDb.connect();
let worker:ReturnType<typeof spawn>|undefined;
try {
  assert.equal((await admin.query('SELECT count(*)::int n FROM cardalog_poc_guard.command WHERE login=$1 AND command=ANY($2)',[roles.web,authCommands.map(([name])=>name)])).rows[0].n,8);
  const mail:{kind:string;token:string}[]=[];
  const service=new AuthService({db:createPoolQueryable(pool),config:{enabled:true},deliver:async m=>{mail.push(m);}});
  const email=`poc-${randomUUID()}@example.invalid`, password=randomBytes(24).toString('hex');
  const registered=await service.register({provider:'password',email,password,display_name:'PoC probe'},{command:'register.v1',idempotencyKey:randomUUID()});
  assert.equal((await service.session(registered.session_token)).authenticated,true);
  assert.equal(mail[0]?.kind,'VERIFY');
  assert.deepEqual(await service.verifyEmail(mail[0]!.token),{email_verified:true});
  const login=await service.login(email,password);
  const actor=await service.resolveSubject(login.session_token);assert.ok(actor);
  assert.equal(actor.email_verified,true);
  await service.updatePreferences(actor,{preferred_game:'MTG',profile_public:false,inventory_public:false});
  const context={service,ownOrigin:'https://cardalog.invalid',origin:'https://cardalog.invalid',contentType:'application/json',csrfHeader:'fixture',cookieHeader:`cardalog_csrf=fixture; cardalog_session=${login.session_token}`};
  process.env.POC_AUTH_RATE_LIMIT='true';
  for(let n=0;n<30;n++) assert.equal((await handlePasswordLogin(context,{})).status,422);
  assert.equal((await handlePasswordLogin(context,{})).status,429);
  assert.equal((await handleLogout({...context,origin:'https://attacker.invalid'})).status,403);
  assert.equal((await handleLogout({...context,csrfHeader:null})).status,403);
  assert.equal((await service.session(login.session_token)).authenticated,true);
  const signedOut=await handleLogout(context);assert.equal(signedOut.status,200);assert.match(signedOut.setCookies[0]!,/Max-Age=0/);
  assert.equal((await handlePasswordLogin(context,{})).status,429);
  delete process.env.POC_AUTH_RATE_LIMIT;
  assert.equal((await service.session(login.session_token)).authenticated,false);
  let release!:()=>void;
  const gate=new Promise<void>(r=>{release=r;});
  let started!:()=>void;
  const sending=new Promise<void>(r=>{started=r;});
  const resetService=new AuthService({db:createPoolQueryable(pool),config:{enabled:true},deliver:async m=>{
    // A separate admin connection sees the real committed guarded token before delivery.
    assert.equal((await admin.query(`SELECT count(*)::int n FROM "AuthToken" WHERE token_hash=$1 AND kind='RESET'`,[hashOpaqueToken(m.token)])).rows[0].n,1);
    mail.push(m);started();await gate;
  }});
  try {
    const existing=await handlePasswordResetRequest({...context,service:resetService},{email});
    const missing=await handlePasswordResetRequest({...context,service:resetService},{email:`missing-${randomUUID()}@example.invalid`});
    assert.deepEqual(existing,missing);assert.equal(existing.status,200);
    await sending;assert.equal(mail[1]?.kind,'RESET');
  } finally {release();await resetService.closeMailDelivery();}
  console.log('PASS R2 guarded logout despite exhausted credential budget; CSRF/Origin retained; reset HTTP completes before gated post-commit delivery');
  await service.resetConfirm(mail[1]!.token,password+'new');
  await assert.rejects(service.login(email,password));
  const resetLogin=await service.login(email,password+'new');assert.ok(resetLogin.session_token);
  console.log('PASS real restricted production auth: register/verify/login/preferences/logout/reset; 8 deployed commands');
  for(const [name,client] of [['web',pool],['worker',workerDb]] as const) {
    const flags=(await client.query('SELECT rolsuper,rolcreatedb,rolcreaterole,rolbypassrls FROM pg_roles WHERE rolname=current_user')).rows[0];
    assert.deepEqual(Object.values(flags),[false,false,false,false]);
    await assert.rejects(client.query('CREATE TABLE public.poc_forbidden(id int)'),{code:'42501'});
    await assert.rejects(client.query(`UPDATE "User" SET operator=true WHERE id=$1`,[registered.user_id]),{code:'42501'});
    await assert.rejects(client.query('SELECT * FROM cardalog_poc_guard.command'),{code:'42501'});
    console.log(`PASS ${name} role negative DDL/raw identity/private registry controls`);
  }
  worker=spawn(process.execPath,['--conditions=react-server','--import','tsx','src/worker/index.ts'],{env:{...process.env,DATABASE_URL:workerUrl.toString(),POC_DEMO_CATALOGUE:'true'},stdio:['ignore','pipe','pipe']});
  let workerLog='';worker.stdout?.on('data',b=>{workerLog+=b.toString();});worker.stderr?.on('data',b=>{workerLog+=b.toString();});
  let committed=false;
  for(let n=0;n<100;n++) {
    committed=(await admin.query(`SELECT EXISTS(SELECT 1 FROM "WorkerJob" WHERE kind='ingestion' AND cursor='poc-demo-v1' AND accepted_count=1) ok`)).rows[0].ok;
    if(committed) break;
    if(worker.exitCode!==null) break;
    await new Promise(r=>setTimeout(r,100));
  }
  assert.ok(committed,`worker checkpoint not observed: ${workerLog}`);
  // Existing ingestion intentionally records a null-valued snapshot for missing
  // price data. Absence is not a numeric zero or a fabricated quote.
  assert.deepEqual((await admin.query('SELECT value_cents::text,source FROM "PricePoint"')).rows,[{value_cents:null,source:'SYNTHETIC:v1'}]);
  const stop=new Promise(resolve=>worker!.once('exit',(code,signal)=>resolve({code,signal})));worker.kill('SIGTERM');
  assert.deepEqual(await stop,{code:0,signal:null});worker=undefined;
  console.log('PASS actual worker process: one synthetic catalogue checkpoint/receipt, no prices, clean SIGTERM');
  // Same operations as hosted journey, using deployment-created roles/grants,
  // real guarded signup/session and the worker-created synthetic variant.
  // Direct handlers are not a replacement for built browser/storage acceptance.
  process.env.CARDALOG_TRUSTED_ORIGIN='http://localhost:3000';
  const variant=(await pool.query('SELECT id FROM "Variant" LIMIT 1')).rows[0].id as string;
  const key=randomBytes(32);
  const req=(body:unknown,headers:Record<string,string>={})=>new Request('http://inventory-internal.test:3000/api/collection/lots',{
    method:'POST',headers:{host:'localhost:3000',origin:'http://localhost:3000','content-type':'application/json',cookie:`cardalog_session=${resetLogin.session_token}`,...headers},body:JSON.stringify(body),
  });
  const inventoryDeps={resolve:async(request:Request)=>{
    const subject=await resolveInventoryActor(runtime,request);
    return subject?new InventoryService(runtime,subject,key):null;
  }};
  const add={variant_id:variant,condition:'NM',quantity:2,expected_stock_version:0,idempotency_key:randomUUID()};
  const receiptsBefore=(await admin.query('SELECT count(*)::int n FROM "MutationReceipt"')).rows[0].n;
  for(const headers of [{origin:'http://attacker.invalid'},{host:'attacker.invalid','x-forwarded-host':'localhost:3000'},{'sec-fetch-site':'cross-site'}]) {
    assert.equal((await handleInventoryRequest(req(add,headers),'ADD',inventoryDeps)).status,403);
  }
  assert.equal((await handleInventoryRequest(req(add,{cookie:''}),'ADD',inventoryDeps)).status,401);
  assert.equal((await admin.query('SELECT count(*)::int n FROM "MutationReceipt"')).rows[0].n,receiptsBefore);
  const inventoryCall=async(action:InventoryAction,body:unknown)=>{
    const response=await handleInventoryRequest(req(body),action,inventoryDeps);
    assert.equal(response.status,200,`${action}: ${await response.clone().text()}`);
    return (await response.json()).data;
  };
  await inventoryCall('ADD',add);
  await inventoryCall('KEEP',{variant_id:variant,keep:0,expected_stock_version:1,idempotency_key:randomUUID()});
  const listingResponse=await handleListingsRequest(req({variant_id:variant,condition:'NM',quantity:1,unit_price_cents:'100',expected_stock_version:2,idempotency_key:randomUUID(),note:'SYNTHETIC restricted PoC probe'}),'CREATE',{
    resolve:async request=>{const subject=await resolveListingsActor(runtime,request);return subject?new ListingsService(runtime,subject,key):null;},
  });
  assert.equal(listingResponse.status,200,`CREATE: ${await listingResponse.clone().text()}`);
  const listing=(await listingResponse.json()).data.current;
  assert.ok(listing.listing_id);
  assert.deepEqual((await pool.query('SELECT quantity,version FROM "Listing" WHERE id=$1',[listing.listing_id])).rows,[{quantity:1,version:0}]);
  const subject=await resolveInventoryActor(runtime,req({}));assert.ok(subject);
  const stock=await new InventoryService(runtime,subject,key).read(variant);
  assert.equal(stock.owned,2);assert.equal(stock.keep,0);assert.equal(stock.offered,1);assert.equal(stock.stock_version,3);
  assert.equal((await admin.query('SELECT count(*)::int n FROM "MutationReceipt"')).rows[0].n,receiptsBefore+3);
  await assert.rejects(pool.query('UPDATE "Lot" SET quantity=999 WHERE user_id=$1',[registered.user_id]));
  console.log('PASS R3 restricted deployed web role: internal-URL ADD -> KEEP -> listing CREATE, persisted stock/receipts; Origin/Host/cross-site/anonymous/raw-write negatives');
  // Actual restricted-role social/share journey; no seeded operator and no
  // fixture role shortcut. Real guarded registration and verification for
  // buyer and unrelated collector use the same deployment login.
  const registerVerified=async(name:string)=>{
    const startIndex=mail.length;
    const user=await service.register({provider:'password',email:`poc-${randomUUID()}@example.invalid`,password:randomBytes(24).toString('hex'),display_name:name},{command:'register.v1',idempotencyKey:randomUUID()});
    assert.equal(mail[startIndex]?.kind,'VERIFY');
    await service.verifyEmail(mail[startIndex]!.token);
    assert.equal((await service.resolveSubject(user.session_token))?.email_verified,true);
    return user;
  };
  const buyer=await registerVerified('Synthetic buyer');
  const outsider=await registerVerified('Synthetic nonparticipant');
  const socialReq=(path:string, token:string|null, body?:unknown)=>new Request(`http://social-internal.test:3000${path}`,{
    method:body===undefined?'GET':'POST',
    headers:{host:'localhost:3000',origin:'http://localhost:3000','content-type':'application/json',...(token?{cookie:`cardalog_session=${token}`}:{})},
    ...(body===undefined?{}:{body:JSON.stringify(body)}),
  });
  const messagesDeps={resolve:async(request:Request)=>{
    const subject=await resolveMessagesActor(runtime,request);
    return subject?new MessagesService(runtime,subject):null;
  }};
  const moderationDeps={resolve:async(request:Request)=>{
    const subject=await resolveModerationActor(runtime,request);
    return subject?new ModerationService(runtime,subject):null;
  }};
  const trustDeps={resolve:async(request:Request)=>{
    const subject=await resolveTrustActor(runtime,request);
    return subject?new TrustService(runtime,subject):null;
  }};
  const data=async(response:Response)=>{
    assert.equal(response.status,200,await response.clone().text());
    assert.match(response.headers.get('cache-control')??'',/private, no-store/);
    return (await response.json()).data as unknown;
  };
  const enquire={listing_id:listing.listing_id,idempotency_key:randomUUID()};
  assert.equal((await handleMessagesRequest(socialReq('/api/messages/enquire',null,enquire),'ENQUIRE',messagesDeps)).status,401);
  assert.equal((await handleMessagesRequest(socialReq('/api/messages/enquire',resetLogin.session_token,enquire),'ENQUIRE',messagesDeps)).status,403);
  const opened=ThreadSchema.parse(await data(await handleMessagesRequest(socialReq('/api/messages/enquire',buyer.session_token,enquire),'ENQUIRE',messagesDeps)));
  assert.equal(opened.buyer_id,buyer.user_id);
  assert.equal(opened.seller_id,registered.user_id);
  const conversation=opened.conversation_id;
  const delivered=ThreadSchema.parse(await data(await handleMessagesRequest(socialReq('/api/messages/send',buyer.session_token,{conversation_id:conversation,body:'Synthetic restricted-role enquiry',idempotency_key:randomUUID()}),'SEND',messagesDeps)));
  const text=delivered.messages.find(m=>m.kind==='TEXT');assert.ok(text);
  const threadsPath='/api/messages/threads';
  assert.deepEqual(await data(await handleMessagesRequest(socialReq(threadsPath,outsider.session_token),'THREADS',messagesDeps)),[]);
  const sellerThreads=ThreadSummarySchema.array().parse(await data(await handleMessagesRequest(socialReq(threadsPath,resetLogin.session_token),'THREADS',messagesDeps)));
  assert.equal(sellerThreads.length,1);assert.equal(sellerThreads[0]!.conversation_id,conversation);
  assert.equal(sellerThreads[0]!.unread_count,2);
  const threadPath=`/api/messages/thread?conversation_id=${conversation}`;
  assert.equal((await handleMessagesRequest(socialReq(threadPath,outsider.session_token),'THREAD',messagesDeps)).status,404);
  assert.equal((await handleMessagesRequest(socialReq('/api/messages/send',outsider.session_token,{conversation_id:conversation,body:'Synthetic nonparticipant denial',idempotency_key:randomUUID()}),'SEND',messagesDeps)).status,404);
  const read=ThreadSchema.parse(await data(await handleMessagesRequest(socialReq('/api/messages/read',resetLogin.session_token,{conversation_id:conversation,last_read_message_id:text.message_id,idempotency_key:randomUUID()}),'READ',messagesDeps)));
  assert.equal(read.unread_count,0);
  const reportInput={target_kind:'MESSAGE',target_id:text.message_id,reason:'Synthetic participant report',idempotency_key:randomUUID()};
  assert.equal((await handleModerationRequest(socialReq('/api/reports',outsider.session_token,reportInput),'REPORT',moderationDeps)).status,404);
  const reported=ReportSchema.parse(await data(await handleModerationRequest(socialReq('/api/reports',resetLogin.session_token,reportInput),'REPORT',moderationDeps)));
  assert.equal(reported.target_id,text.message_id);
  assert.equal((await handleModerationRequest(socialReq('/api/reports',resetLogin.session_token),'REPORTS',moderationDeps)).status,403);
  assert.equal((await handleModerationRequest(socialReq('/api/moderation/act',buyer.session_token,{report_id:reported.report_id,action:'DISABLE_USER',reason:'Synthetic nonoperator denial',idempotency_key:randomUUID()}),'ACT',moderationDeps)).status,403);
  const reference=ReferenceSchema.parse(await data(await handleTrustRequest(socialReq('/api/references',buyer.session_token,{subject_id:registered.user_id,body:'Synthetic trust reference',idempotency_key:randomUUID()}),'REFERENCE',trustDeps)));
  assert.equal(reference.author_id,buyer.user_id);
  assert.equal((await handleTrustRequest(socialReq('/api/reviews',buyer.session_token,{reservation_id:randomUUID(),rating:5,body:null,idempotency_key:randomUUID()}),'REVIEW',trustDeps)).status,403);
  await assert.rejects(pool.query(`INSERT INTO "Message"(id,conversation_id,sender_id,kind,body) VALUES($1,$2,$3,'TEXT','unguarded synthetic denial')`,[randomUUID(),conversation,buyer.user_id]),{code:'42501'});
  assert.equal((await admin.query('SELECT count(*)::int n FROM "Message" WHERE conversation_id=$1',[conversation])).rows[0].n,2);
  assert.equal((await admin.query('SELECT count(*)::int n FROM "Report" WHERE target_id=$1',[text.message_id])).rows[0].n,1);
  assert.equal((await admin.query('SELECT count(*)::int n FROM "ModerationAction"')).rows[0].n,0);
  const sellerActor=await service.resolveSubject(resetLogin.session_token);assert.ok(sellerActor);
  const sharing=new SharingReader(createPoolQueryable(pool));
  const exporter=new ExportService(createPoolQueryable(pool),sellerActor);
  const anonymousExporter=new ExportService(createPoolQueryable(pool),null);
  await assert.rejects(sharing.profile(registered.user_id),{message:'NOT_FOUND'});
  await assert.rejects(sharing.inventory(registered.user_id),{message:'NOT_FOUND'});
  await assert.rejects(anonymousExporter.csv(),{message:'FORBIDDEN'});
  await assert.rejects(anonymousExporter.csv(registered.user_id),{message:'NOT_FOUND'});
  await service.updatePreferences(sellerActor,{preferred_game:'MTG',profile_public:true,inventory_public:true});
  assert.equal((await sharing.profile(registered.user_id)).display_name,'PoC probe');
  const sharedHoldings=await sharing.inventory(registered.user_id);
  assert.equal(sharedHoldings[0]?.variant_id,variant);assert.equal(sharedHoldings[0]?.quantity,'2');
  assert.deepEqual(Object.keys(sharedHoldings[0]!).sort(),['collector_number','condition','finish','game','language','name','quantity','set_code','variant_id']);
  assert.match(await exporter.csv(),/variant_id,game,name,set_code,collector_number,finish,language,condition,quantity/);
  assert.equal(await exporter.csv(),await anonymousExporter.csv(registered.user_id));
  const exported=await exporter.decklist('MTG');assert.match(exported.text,/^2 SYNTHETIC/);assert.deepEqual(exported.omissions,[]);
  await service.updatePreferences(sellerActor,{preferred_game:'MTG',profile_public:false,inventory_public:false});
  await assert.rejects(sharing.profile(registered.user_id),{message:'NOT_FOUND'});
  await assert.rejects(anonymousExporter.csv(registered.user_id),{message:'NOT_FOUND'});
  // Never grant operator identity or deletion/key/worker authority to web.
  const [permissions]=(await pool.query(`SELECT
    has_function_privilege(current_user,'request_deletion_v1(uuid,uuid)','EXECUTE') deletion,
    has_function_privilege(current_user,'detached_ack_v1(uuid,uuid,uuid,uuid,text)','EXECUTE') detached_ack,
    has_function_privilege(current_user,'enter_moderation_v1(text,uuid,uuid,uuid,text,text,uuid)','EXECUTE') moderation,
    has_table_privilege(current_user,'"CounterpartMessage"','INSERT') detached_write,
    has_table_privilege(current_user,'"RetainedEvidence"','SELECT') retained_read`)).rows;
  assert.deepEqual(permissions,{deletion:false,detached_ack:true,moderation:false,detached_write:false,retained_read:false});
  assert.equal((await admin.query('SELECT count(*)::int n FROM cardalog_poc_guard.command WHERE login=$1 AND command=ANY($2)',[roles.web,socialCommands.map(([name])=>name)])).rows[0].n,socialCommands.length);
  console.log('PASS deployed restricted role: two verified participant accounts enquire/send/ack/report/reference; nonparticipant/anonymous/nonoperator/raw-write denies; consent and safe export checks; external deletion withheld');
  const before=(await admin.query('SELECT count(*)::int n FROM "MutationReceipt"')).rows[0].n;
  await provision(admin,env);
  init();
  assert.equal((await admin.query('SELECT count(*)::int n FROM "MutationReceipt"')).rows[0].n,before);
  assert.equal((await service.session(resetLogin.session_token)).authenticated,true);
  const migrationRows=(await admin.query('SELECT migration_name,finished_at,rolled_back_at FROM _prisma_migrations')).rows;
  assertAcceptedMigrationHistory(migrationRows);
  console.log(`PASS full-history migration and idempotent admin rerun preserve password/session/receipts and ${migrationRows.length} completed migration rows: ${acceptedMigrations.join(', ')}`);

  // Real deployed role ACLs and explicit approval/revocation only. The demo
  // worker was stopped above; no TCGCSV process or external request is started.
  const canIngest=async(client:pg.Client|pg.Pool)=>(await client.query(`SELECT has_function_privilege(current_user,'ingest_tcgcsv_page_v1(uuid,uuid,bigint,jsonb)','EXECUTE') allowed`)).rows[0].allowed;
  const capabilities=async()=>(await admin.query(`SELECT source FROM cardalog_poc_jobs.capability WHERE login=$1 AND kind='ingestion' ORDER BY source`,[roles.worker])).rows.map(row=>row.source);
  assert.equal(await canIngest(workerDb),false);
  assert.equal(await canIngest(pool),false);
  assert.equal((await pool.query('SELECT count(*)::int n FROM "ProviderApproval" WHERE enabled')).rows[0].n,0);
  const liveEnv={...env,POC_DEMO_CATALOGUE:'false',TCGCSV_ENABLED_GAMES:'MTG,LORCANA',TCGCSV_APPROVAL_REFERENCE:'Disposable ACL test only - do not fetch provider'};
  await provision(admin,liveEnv);
  assert.deepEqual(await capabilities(),['TCGCSV:LORCANA','TCGCSV:MTG']);
  assert.equal(await canIngest(workerDb),true);
  assert.equal(await canIngest(pool),false);
  const approvals=async(client:pg.Client|pg.Pool)=>(await client.query('SELECT game_code,source,enabled,approved_at FROM "ProviderApproval" ORDER BY game_code::text')).rows;
  const first=await approvals(pool);
  assert.deepEqual(first,await approvals(workerDb));
  assert.deepEqual(first.map(({game_code,source,enabled})=>({game_code,source,enabled})),[
    {game_code:'LORCANA',source:'TCGCSV',enabled:true},{game_code:'MTG',source:'TCGCSV',enabled:true},
  ]);
  const status=await pool.query('SELECT * FROM "TCGCSVSyncStatus"');
  assert.equal(status.rows.length,4);
  assert.ok(!status.fields.some(field=>field.name==='approval_ref'));
  await assert.rejects(workerDb.query('SELECT * FROM "TCGCSVSyncStatus"'),{code:'42501'});
  for(const client of [pool,workerDb]){
    await assert.rejects(client.query('SELECT approval_ref FROM "ProviderApproval"'),{code:'42501'});
    await assert.rejects(client.query('UPDATE "ProviderApproval" SET enabled=false'),{code:'42501'});
    await assert.rejects(client.query('DELETE FROM "ProviderApproval"'),{code:'42501'});
    await assert.rejects(client.query(`INSERT INTO "ProviderApproval"(game_code,source,approval_ref,approved_at,enabled) VALUES('POKEMON','TCGCSV','not an approval',clock_timestamp(),true)`),{code:'42501'});
  }
  await assert.rejects(workerDb.query("SELECT * FROM claim_job_v1('ingestion','TCGCSV:POKEMON',60)"),{code:'42501'});
  await provision(admin,liveEnv);
  assert.deepEqual(await approvals(pool),first);
  // Omitted game is disabled rather than deleted, approval evidence stays in
  // its private record and old receipts/fixtures remain intact.
  await provision(admin,{...liveEnv,TCGCSV_ENABLED_GAMES:'MTG'});
  assert.deepEqual(await capabilities(),['TCGCSV:MTG']);
  const omitted=(await approvals(pool)).find(row=>row.game_code==='LORCANA');
  assert.equal(omitted?.enabled,false);
  await assert.rejects(workerDb.query("SELECT * FROM claim_job_v1('ingestion','TCGCSV:LORCANA',60)"),{code:'42501'});
  await provision(admin,{...liveEnv,TCGCSV_ENABLED_GAMES:''});
  assert.deepEqual(await capabilities(),[]);
  assert.equal(await canIngest(workerDb),false);
  assert.equal(await canIngest(pool),false);
  assert.equal((await pool.query('SELECT count(*)::int n FROM "ProviderApproval" WHERE enabled')).rows[0].n,0);
  assert.equal((await admin.query('SELECT count(*)::int n FROM "MutationReceipt"')).rows[0].n,before);
  assert.deepEqual((await admin.query('SELECT value_cents::text,source FROM "PricePoint"')).rows,[{value_cents:null,source:'SYNTHETIC:v1'}]);
  console.log('PASS restricted TCGCSV approval ACL, per-game capability, idempotent reference, omission/revocation and preserved data (no provider network)');
} finally {worker?.kill('SIGTERM');await runtime.$disconnect();await pool.end();await workerDb.end();await admin.end();}
