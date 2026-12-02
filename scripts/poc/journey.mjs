import assert from 'node:assert/strict';
import { randomBytes,randomUUID } from 'node:crypto';
import { chromium } from '@playwright/test';
import { mailToken } from './mail-token.mjs';
import { apiData } from './api-response.mjs';

// Real browser requests only: no interception, storageState, fixture session,
// Cookie/Origin overrides or manually manufactured auth cookies.
export async function journey({query,restart,checkDeleted,origin='http://localhost:3000',mailOrigin='http://localhost:8025',demoMode='true'}) {
  const browser=await chromium.launch({headless:true,...(process.env.POC_BROWSER_EXECUTABLE?{executablePath:process.env.POC_BROWSER_EXECUTABLE,args:['--no-sandbox','--disable-dev-shm-usage']}: {})});
  const context=await browser.newContext();const page=await context.newPage();
  const email=`poc-${randomUUID()}@example.invalid`,password=randomBytes(24).toString('hex');
  async function api(path,body,method=body===undefined?'GET':'POST') {
    const result=await page.evaluate(async ({path,body,method})=>{
      const csrf=document.cookie.split(';').map(s=>s.trim()).find(s=>s.startsWith('cardalog_csrf='))?.split('=')[1];
      const response=await fetch(path,{method,headers:body===undefined?{}:{'Content-Type':'application/json',...(csrf?{'X-CSRF-Token':decodeURIComponent(csrf)}:{})},...(body===undefined?{}:{body:JSON.stringify(body)})});
      return {status:response.status,text:await response.text()};
    },{path,body,method});
    return apiData(path,method,result);
  }
  async function token(subject) {
    for(let n=0;n<60;n++) {
      const r=await fetch(`${mailOrigin}/api/v1/messages`);assert.ok(r.ok,'Mailpit API unavailable');
      const messages=await r.json();
      const found=messages.messages?.find(m=>m.Subject===subject&&m.To?.some(t=>t.Address===email));
      if(found) {
        const detail=await fetch(`${mailOrigin}/api/v1/message/${found.ID}`);assert.ok(detail.ok,'Mailpit message API unavailable');
        const full=await detail.json();
        return mailToken(full.Text);
      }
      await new Promise(r=>setTimeout(r,500));
    }
    throw new Error('SMTP delivery not observed');
  }
  async function submit(fields,button) {
    for(const [label,value] of Object.entries(fields)) await page.getByLabel(label,{exact:true}).fill(value);
    await page.getByRole('button',{name:button,exact:true}).click();
  }
  try {
    await page.goto(`${origin}/register`);
    assert.equal(await page.getByRole('button',{name:'Continue with Google'}).count(),0);
    for(const path of ['/api/auth/google/start','/api/auth/google/callback']) assert.equal((await page.request.get(`${origin}${path}`)).status(),403);
    await submit({'Display name':'Synthetic PoC browser','Email':email,'Password':password},'Create account');
    await page.waitForURL('**/catalogue');
    const cookies=await context.cookies(origin);const sessionCookie=cookies.find(c=>c.name==='cardalog_session');
    assert.ok(sessionCookie?.httpOnly && sessionCookie.secure && sessionCookie.sameSite==='Lax','session cookie policy changed');
    assert.equal((await api('/api/auth/session')).authenticated,true);
    console.log('PASS built UI signup, browser Secure/HttpOnly/Lax cookie, direct Google refusals');
    const verify=await token('Verify your Cardalog email');
    await page.goto(`${origin}/verify-email`);
    await submit({'Verification or reset token':verify},'Verify email');
    await page.getByRole('status').filter({hasText:'Your email is verified'}).waitFor();
    assert.equal((await api('/api/auth/session')).user.email_verified,true);
    console.log('PASS real SMTP verification and guarded token consumption');
    let variant='';
    const fourGames=demoMode==='four-games';
    const gameCodes=['MTG','POKEMON','RIFTBOUND','LORCANA'];
    for(let n=0;n<60;n++) {
      variant=await query(`SELECT target_id FROM cardalog_poc."SourceIdentity" WHERE game_code='MTG' AND source='SYNTHETIC:v1' AND source_id='poc-demo-variant'`);
      if(variant && (!fourGames||await query(`SELECT count(*) FROM cardalog_poc."WorkerJob" WHERE kind='ingestion' AND cursor IN ('poc-four-demo-MTG-v1','poc-four-demo-POKEMON-v1','poc-four-demo-RIFTBOUND-v1','poc-four-demo-LORCANA-v1') AND quarantine_count=0`)==='4')) break;
      await new Promise(r=>setTimeout(r,500));
    }
    assert.match(variant,/^[0-9a-f-]{36}$/);
    if(fourGames) {
      assert.equal(await query(`SELECT sum(accepted_count) FROM cardalog_poc."WorkerJob" WHERE kind='ingestion'`),'9');
      assert.equal(await query(`SELECT count(*) FROM cardalog_poc."Variant"`),'9');
      const gameIds=new Set();
      for(const game of gameCodes) {
        const route=`/api/catalogue?game=${game}&set=POC-FOUR-DEMO`;
        const response=await page.request.get(origin+route);
        const body=apiData(route,'GET',{status:response.status(),text:await response.text()});
        assert.equal(body.mode,'fixture');
        assert.equal(body.total,2);
        assert.equal(body.rows.length,2);
        for(const row of body.rows) {
          assert.equal(row.game,game);
          assert.ok(!gameIds.has(row.id));
          gameIds.add(row.id);
        }
        assert.deepEqual(body.rows.map(row=>row.finish).sort(),['FOIL','NORMAL']);
      }
      console.log('PASS four independent synthetic ingestion checkpoints, scoped catalogue projections and distinct variant identities');
    } else assert.equal(await query(`SELECT count(*) FROM cardalog_poc."WorkerJob" WHERE kind='ingestion' AND cursor='poc-demo-v1' AND accepted_count=1`),'1');
    assert.equal(await query(`SELECT count(*) FROM cardalog_poc."PricePoint" WHERE value_cents IS NOT NULL`),'0');
    console.log('PASS real worker persisted synthetic checkpoint; no invented market price');
    await api('/api/collection/lots',{variant_id:variant,condition:'NM',quantity:2,expected_stock_version:0,idempotency_key:randomUUID()});
    await api('/api/collection/keep',{variant_id:variant,keep:0,expected_stock_version:1,idempotency_key:randomUUID()},'PUT');
    const listing=(await api('/api/listings',{variant_id:variant,condition:'NM',quantity:1,unit_price_cents:'100',expected_stock_version:2,idempotency_key:randomUUID(),note:'SYNTHETIC PoC browser fixture, not a market quote'})).current;
    assert.ok(listing.listing_id);
    // Authored one-pixel PNG, no external image/provider traffic.
    const bytes=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j5ioAAAAASUVORK5CYII=','base64');
    async function upload(label) {
      const intent=await api('/api/photos/presign',{listing_id:listing.listing_id,content_type:'image/png',size_bytes:bytes.length,label,idempotency_key:randomUUID()});
      assert.equal(new URL(intent.upload_url).hostname,'localhost','upload URL contains Docker-only DNS');
      const putStatus=await page.evaluate(async ({url,bytes})=>(await fetch(url,{method:'PUT',headers:{'Content-Type':'image/png'},body:new Uint8Array(bytes)})).status,{url:intent.upload_url,bytes:[...bytes]});
      assert.ok(putStatus<300,`stock S3 browser PUT failed ${putStatus}`);
      assert.ok([401,403].includes((await fetch(intent.upload_url.split('?')[0])).status),'anonymous object read allowed');
      assert.ok([401,403].includes((await fetch(intent.upload_url.split('?')[0],{method:'PUT',body:'forbidden'})).status),'anonymous object write allowed');
      const reconciliation=await api('/api/photos/reconcile',{listing_id:listing.listing_id,photo_ids:[intent.photo_id],mutation:null,probe_photo_id:intent.photo_id});
      assert.equal(reconciliation.pending.find(p=>p.photo_id===intent.photo_id)?.bytes,'PRESENT_UNVERIFIED','authenticated server HEAD not observed');
      const done=await api('/api/photos/finalize',{listing_id:listing.listing_id,finalize_token:intent.finalize_token,idempotency_key:randomUUID()});
      await checkDeleted(decodeURIComponent(new URL(intent.upload_url).pathname.split('/').slice(2).join('/')));
      const absent=await page.evaluate(async url=>{const r=await fetch(url,{method:'PUT',headers:{'Content-Type':'image/png'},body:new Uint8Array([1])});return r.status;},intent.upload_url);
      // A presigned PUT remains replayable until TTL. Do not claim writer
      // closure; this adversarial staging rewrite must not alter the final copy.
      assert.ok(absent<300);
      return done.photos.find(p=>p.photo_id===intent.photo_id);
    }
    const first=await upload('Synthetic saved object');const other=await upload('Unrelated saved object');
    assert.ok(first?.image_url&&other?.image_url);
    const current=(await api(`/api/listings/${listing.listing_id}`));
    await api(`/api/listings/${listing.listing_id}/photos`,{expected_version:current.version,photos:[first,other].map(p=>({photo_id:p.photo_id,label:p.label})),idempotency_key:randomUUID()},'PATCH');
    async function checkSaved() {
      for(const photo of [first,other]) {
        const body=await page.evaluate(async path=>{const r=await fetch(path);return {status:r.status,bytes:[...new Uint8Array(await r.arrayBuffer())]};},photo.image_url);
        assert.equal(body.status,200);assert.deepEqual(body.bytes,[...bytes]);
        const objectPath=await query(`SELECT object_key FROM cardalog_poc."ListingPhoto" WHERE id='${photo.photo_id}'`);
        assert.ok([401,403].includes((await fetch(`http://localhost:9000/cardalog-poc-photos/${objectPath}`)).status),'final object anonymously readable');
      }
      assert.equal((await api('/api/auth/session')).authenticated,true);
    }
    await checkSaved();
    const receipts=await query('SELECT count(*) FROM cardalog_poc."MutationReceipt"');
    await restart('recreate');await checkSaved();
    await restart('down-up');await checkSaved();
    assert.equal(await query('SELECT count(*) FROM cardalog_poc."MutationReceipt"'),receipts,'init or worker duplicated receipts');
    console.log('PASS private stock S3 PUT/authenticated GET/COPY/HEAD/DELETE; two saved photos/account survive recreate and down/up without -v');
    await api('/api/auth/logout',{});assert.equal((await api('/api/auth/session')).authenticated,false);
    await page.goto(`${origin}/sign-in`);await submit({'Email':email,'Password':password},'Sign in with email');await page.waitForURL('**/catalogue');
    await page.goto(`${origin}/reset-password`);await submit({'Email':email},'Request password reset');
    await page.getByRole('status').filter({hasText:'Request accepted'}).waitFor();
    const reset=await token('Reset your Cardalog password');
    await page.goto(`${origin}/reset-password/confirm`);await submit({'Verification or reset token':reset,'New password':password+'new'},'Reset password');
    await page.getByRole('status').filter({hasText:'Password updated'}).waitFor();
    assert.equal((await api('/api/auth/session')).authenticated,false);
    await page.goto(`${origin}/sign-in`);await submit({'Email':email,'Password':password+'new'},'Sign in with email');await page.waitForURL('**/catalogue');
    assert.equal((await api('/api/auth/session')).authenticated,true);
    console.log('PASS logout/login/real reset SMTP/reset revocation/new-password browser login');
  } finally {await context.close();await browser.close();}
}
