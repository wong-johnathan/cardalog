import {test,expect} from '@playwright/test';
import {createRequire} from 'node:module';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {safeReturn} from '../../../src/components/shell/safe-return';

test('auth-ui safe-return allowlist excludes external and credential query state',()=>{
  for(const bad of ['https://evil.example','//evil.example','/\\evil.example','/collection?password=secret','/%2f%2fevil','/messages/private-id','/account#draft','javascript:alert(1)'])expect(safeReturn(bad)).toBe('/catalogue');
  for(const good of ['/collection','/marketplace','/cards/fixture-identity','/sets/fixture-set'])expect(safeReturn(good)).toBe(good);
});
test('auth-ui injected rejection: linked validation, credential clearing and no replay',async({page})=>{
  test.skip(process.env.AUTH_PASSWORD_ENABLED==='false','Enabled deployment UI seam test');
  let submissions=0;
  await page.route('**/api/auth/password/login',async route=>{submissions++;await route.fulfill({status:401,json:{ok:false,error:{code:'UNAUTHENTICATED',request_id:'synthetic-fault'}}});});
  await page.goto('/sign-in?reason=expired&returnTo=%2Fcollection');
  await page.getByRole('button',{name:'Sign in with email'}).click();
  await expect(page.locator('.auth-panel [role="alert"]')).toBeFocused();
  await expect(page.getByLabel('Email',{exact:true})).toHaveAttribute('aria-invalid','true');
  expect(submissions).toBe(0);
  await page.getByLabel('Email',{exact:true}).fill('synthetic@example.invalid');
  await page.getByLabel('Password',{exact:true}).fill('synthetic-fixture-not-a-real-secret');
  await page.getByRole('button',{name:'Sign in with email'}).click();
  await expect(page.locator('.auth-panel [role="alert"]')).toContainText('not accepted');
  await expect(page.getByLabel('Password',{exact:true})).toHaveValue('');
  expect(submissions).toBe(1);expect(page.url()).toContain('/sign-in');
  await page.reload();await expect(page.getByLabel('Password',{exact:true})).toHaveValue('');
  expect(submissions).toBe(1);
  expect(await page.evaluate(()=>Object.keys(localStorage).length+Object.keys(sessionStorage).length)).toBe(0);
});
test('filters computed contrast, targets and internally scrollable last content',async({page},testInfo)=>{
  const require=createRequire(import.meta.url);
  const {buildSync}=require(createRequire(require.resolve('tsx')).resolve('esbuild')) as {buildSync:(options:unknown)=>{outputFiles:{text:string}[]}};
  const bundle=buildSync({entryPoints:['tests/browser/shell/filter-harness.tsx'],bundle:true,write:false,platform:'browser',jsx:'automatic',define:{'process.env.NODE_ENV':'"production"'}}).outputFiles[0]!.text;
  await page.route('**/__f0_filters',route=>route.fulfill({contentType:'text/html',body:`<!doctype html><html lang="en"><head><title>F0 fixture</title><style>${readFileSync('app/globals.css','utf8')}</style></head><body><div id="fixture"></div><script>${bundle.replaceAll('</script','<\\/script')}</script></body></html>`}));
  await page.setViewportSize({width:320,height:420});await page.goto('/__f0_filters');
  await page.getByRole('button',{name:'Filters & sort'}).click();
  const metrics=await page.evaluate(()=>{
    const root=getComputedStyle(document.documentElement);
    const color=(key:string)=>root.getPropertyValue(key).trim();
    const luminance=(hex:string)=>{
      const raw=hex.replace('#','');
      const expanded=raw.length===3?[...raw].map(x=>x+x).join(''):raw;
      const rgb=expanded.match(/../g)!.map(x=>parseInt(x,16)/255).map(x=>x<=0.04045?x/12.92:((x+0.055)/1.055)**2.4);
      return rgb[0]!*0.2126+rgb[1]!*0.7152+rgb[2]!*0.0722;
    };
    const pairs=[['--ink','--surface',4.5],['--muted','--surface',4.5],['--muted','--canvas',4.5],['--primary','--surface',4.5],['--primary','--soft',4.5],['--surface','--hover',4.5],['--line','--surface',3],['--line','--canvas',3],['--focus','--surface',3],['--focus','--canvas',3],['--warning','--warning-soft',4.5],['--danger','--danger-soft',4.5]] as const;
    const ratios=pairs.map(([a,b,min])=>{const x=luminance(color(a)),y=luminance(color(b));return {a,b,ratio:(Math.max(x,y)+0.05)/(Math.min(x,y)+0.05),min};});
    const sizes=Array.from(document.querySelectorAll<HTMLButtonElement>('dialog button,dialog select')).map(el=>({height:el.getBoundingClientRect().height,font:parseFloat(getComputedStyle(el).fontSize)}));
    const body=document.querySelector<HTMLElement>('.dialog-body')!;body.scrollTop=body.scrollHeight;
    const last=body.lastElementChild!.getBoundingClientRect();const box=body.getBoundingClientRect();
    return {ratios,sizes,lastBottom:last.bottom,scrollBottom:box.bottom};
  });
  for(const ratio of metrics.ratios)expect(ratio.ratio,`${ratio.a}/${ratio.b}`).toBeGreaterThanOrEqual(ratio.min);
  for(const size of metrics.sizes){expect(size.height).toBeGreaterThanOrEqual(44);expect(size.font).toBeGreaterThanOrEqual(16);}
  expect(metrics.lastBottom).toBeLessThanOrEqual(metrics.scrollBottom);
  await testInfo.attach('computed-contrast-and-targets',{body:JSON.stringify(metrics,null,2),contentType:'application/json'});
  await page.screenshot({path:path.join(process.env.F0_EVIDENCE_DIR??'test-results','filters-short-bottom-320.png')});
});
