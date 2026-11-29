import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { spawnSync, spawn } from 'node:child_process';
import pg from 'pg';
import { provision, roles, authCommands } from './provision';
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

const base=process.env.TEST_DATABASE_URL!;
if(process.env.CARDALOG_DISPOSABLE_DB!=='1'||!new URL(base).pathname.endsWith('_test')) throw new Error('DISPOSABLE_DB_REQUIRED');
const env={...process.env,POC_INIT_ADMIN:'true',PRISMA_DATABASE_URL:base,POC_WEB_PASSWORD:randomBytes(32).toString('hex'),POC_WORKER_PASSWORD:randomBytes(32).toString('hex'),POC_DEMO_CATALOGUE:'true'};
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
  const before=(await admin.query('SELECT count(*)::int n FROM "MutationReceipt"')).rows[0].n;
  await provision(admin,env);
  init();
  assert.equal((await admin.query('SELECT count(*)::int n FROM "MutationReceipt"')).rows[0].n,before);
  assert.equal((await service.session(resetLogin.session_token)).authenticated,true);
  const migrationRows=(await admin.query('SELECT migration_name,finished_at,rolled_back_at FROM _prisma_migrations')).rows;
  assertAcceptedMigrationHistory(migrationRows);
  console.log(`PASS full-history migration and idempotent admin rerun preserve password/session/receipts and ${migrationRows.length} completed migration rows: ${acceptedMigrations.join(', ')}`);
} finally {worker?.kill('SIGTERM');await runtime.$disconnect();await pool.end();await workerDb.end();await admin.end();}
