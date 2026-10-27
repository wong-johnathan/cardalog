import {test,expect,type Page} from '@playwright/test';
import {createRequire} from 'node:module';
import {readFileSync} from 'node:fs';
import path from 'node:path';
const require=createRequire(import.meta.url);
const {buildSync}=require(createRequire(require.resolve('tsx')).resolve('esbuild')) as {buildSync:(options:unknown)=>{outputFiles:{text:string}[]}};
const user={id:'10000000-0000-4000-8000-000000000001',display_name:'Synthetic collector',operator:false,email_verified:true,has_password:true,google_linked:false};
async function fixture(page:Page){
  const bundle=buildSync({entryPoints:['tests/browser/shell/auth-harness.tsx'],bundle:true,write:false,platform:'browser',jsx:'automatic',alias:{'next/navigation':path.resolve('tests/browser/shell/router-fixture.tsx'),'next/link':path.resolve('tests/browser/shell/router-fixture.tsx')},define:{'process.env.NODE_ENV':'"production"'}}).outputFiles[0]!.text;
  await page.route('**/__f0_session',route=>route.fulfill({contentType:'text/html',body:`<!doctype html><html lang="en"><head><title>Session fixture</title><style>${readFileSync('app/globals.css','utf8')}</style></head><body><div id="fixture"></div><script>${bundle.replaceAll('</script','<\\/script')}</script></body></html>`}));
  await page.goto('/__f0_session');
}
for(const state of ['401','anonymous','unverified','verified','operator'] as const){
  test(`auth-ui injected session ${state}`,async({page})=>{
    await page.route('**/api/auth/session',route=>route.fulfill({status:state==='401'?401:200,json:state==='401'?{ok:false,error:{code:'UNAUTHENTICATED'}}:{ok:true,data:state==='anonymous'?{authenticated:false,password_auth_enabled:true}:{authenticated:true,user:{...user,email_verified:state!=='unverified',operator:state==='operator'}}}}));
    await fixture(page);
    if(state==='401'){
      await expect(page.getByText('Access could not be checked.',{exact:false})).toHaveCount(3);
    }else if(state==='anonymous'){
      await expect(page.getByText('Sign in to view this private area.',{exact:false})).toHaveCount(3);
    }else{
      await expect(page.getByText('Private fixture content',{exact:true})).toBeVisible();
      await expect(page.getByText('Verified fixture content',{exact:true})).toHaveCount(state==='unverified'?0:1);
      if(state==='unverified')await expect(page.getByText('Verify your email before selling or enabling sharing.')).toBeVisible();
    }
    await expect(page.getByText('Private fixture content',{exact:true})).toHaveCount(['401','anonymous'].includes(state)?0:1);
    await expect(page.getByText('Operator fixture content',{exact:true})).toHaveCount(state==='operator'?1:0);
    await expect(page.getByRole('link',{name:'Operator reports'})).toHaveCount(state==='operator'?1:0);
  });
}
test('auth-ui injected expired session removes protected content, no mutation replay',async({page})=>{
  let expired=false;const writes:string[]=[];
  page.on('request',request=>{if(request.method()!=='GET')writes.push(request.url());});
  await page.route('**/api/auth/session',route=>route.fulfill({json:{ok:true,data:expired?{authenticated:false,password_auth_enabled:true}:{authenticated:true,user:{...user,operator:true}}}}));
  await fixture(page);
  await expect(page.getByText('Private fixture content',{exact:true})).toBeVisible();
  expired=true;await page.evaluate(()=>window.dispatchEvent(new Event('cardalog-auth-changed')));
  await expect(page.getByText('Sign in to view this private area.',{exact:false})).toHaveCount(3);
  await expect(page.getByText('Private fixture content',{exact:true})).toHaveCount(0);
  await expect(page.getByRole('link',{name:'Operator reports'})).toHaveCount(0);
  expect(writes).toEqual([]);
});
