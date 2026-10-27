import {test, expect} from '@playwright/test';
import {createRequire} from 'node:module';
import {readFileSync} from 'node:fs';
import path from 'node:path';
const require = createRequire(import.meta.url);
const esbuild = createRequire(require.resolve('tsx')).resolve('esbuild');
const {buildSync} = require(esbuild) as {buildSync:(options:unknown)=>{outputFiles:{text:string}[]}};
// Bundle the real component in a test-only document. No invented production API.
async function filters(page: import('@playwright/test').Page) {
  const bundle = buildSync({entryPoints:['tests/browser/shell/filter-harness.tsx'],bundle:true,write:false,platform:'browser',jsx:'automatic',define:{'process.env.NODE_ENV':'"production"'}}).outputFiles![0]!.text;
  await page.route('**/__f0_filters',route=>route.fulfill({contentType:'text/html',body:`<!doctype html><html lang="en"><head><title>F0 component fixture</title><style>${readFileSync('app/globals.css','utf8')}</style></head><body><div id="fixture"></div><script>${bundle.replaceAll('</script','<\\/script')}</script></body></html>`}));
  await page.goto('/__f0_filters');
}
for (const width of [320,360,390,768,1440]) {
  test(`shell responsive ${width}`,async({page})=>{
    await page.setViewportSize({width,height:800});
    await page.goto('/');
    await expect(page.getByRole('heading',{level:1})).toHaveCount(1);
    await expect(page.getByRole('navigation',{name:'Primary'}).getByRole('link')).toHaveCount(5);
    await page.keyboard.press('Tab');
    await expect(page.getByRole('link',{name:'Skip to main content'})).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.locator('#main')).toBeFocused();
    expect(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({path:path.join(process.env.F0_EVIDENCE_DIR ?? 'test-results',`shell-${width}.png`),fullPage:true});
  });
  test(`filters draft and responsive ${width}`,async({page})=>{
    await page.setViewportSize({width,height:800}); await filters(page);
    const trigger=page.getByRole('button',{name:'Filters & sort'});
    await expect(page.getByRole('button',{name:'Clear filters',exact:true})).toHaveCount(0);
    await trigger.click();
    const dialog=page.getByRole('dialog',{name:'Filters & sort'});
    await expect(dialog.getByRole('button',{name:'Close',exact:true})).toBeFocused();
    await expect(dialog.getByLabel('Game', {exact:true})).toHaveCount(1);
    await dialog.getByLabel('Game',{exact:true}).selectOption('MTG');
    await dialog.getByLabel('Sort',{exact:true}).selectOption('recent');
    await expect(page.getByRole('status',{name:'Applied'})).toContainText('ALL');
    await dialog.getByRole('button',{name:'Cancel',exact:true}).click();
    await expect(trigger).toBeFocused(); await trigger.click();
    await expect(dialog.getByLabel('Game',{exact:true})).toHaveValue('ALL');
    await dialog.getByLabel('Game',{exact:true}).selectOption('MTG');
    await dialog.getByLabel('Sort',{exact:true}).selectOption('recent');
    await dialog.getByRole('button',{name:'Apply',exact:true}).click();
    await expect(trigger).toBeFocused();
    await expect(page.getByRole('status',{name:'Applied'})).toContainText('MTG');
    await page.getByRole('button',{name:'Clear filters',exact:true}).click();
    await expect(trigger).toBeFocused();
    await expect(page.getByRole('status',{name:'Applied'})).toContainText('recent');
    await trigger.click();
    await dialog.getByRole('button',{name:'Reset',exact:true}).click();
    await expect(dialog.getByLabel('Sort',{exact:true})).toHaveValue('name');
    await page.keyboard.press('Escape');
    await trigger.click();
    await expect(dialog.getByLabel('Sort',{exact:true})).toHaveValue('recent');
    await page.screenshot({path:path.join(process.env.F0_EVIDENCE_DIR ?? 'test-results',`filters-${width}.png`)});
    expect(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  });
}
test('filters keyboard wrap, inertness, backdrop, short height and resize preserve draft',async({page})=>{
  await page.setViewportSize({width:390,height:420}); await filters(page);
  const trigger=page.getByRole('button',{name:'Filters & sort'}); await trigger.click();
  const dialog=page.getByRole('dialog');
  await page.keyboard.press('Shift+Tab');
  await expect(dialog.getByRole('button',{name:'Apply',exact:true})).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(dialog.getByRole('button',{name:'Close',exact:true})).toBeFocused();
  expect(await page.evaluate(()=>document.body.style.overflow)).toBe('hidden');
  await page.getByRole('button',{name:'Background action'}).evaluate(el=>(el as HTMLElement).focus());
  expect(await page.evaluate(()=>document.activeElement?.textContent)).not.toBe('Background action');
  await dialog.getByLabel('Game',{exact:true}).selectOption('LORCANA');
  await page.setViewportSize({width:1440,height:420});
  await expect(dialog).toBeVisible();
  await expect(dialog.getByLabel('Game',{exact:true})).toHaveValue('LORCANA');
  const footer=await dialog.getByRole('button',{name:'Apply',exact:true}).boundingBox();
  expect(footer!.y+footer!.height).toBeLessThanOrEqual(420);
  await page.mouse.click(5,5);
  await expect(dialog).not.toBeVisible(); await expect(trigger).toBeFocused();
  expect(await page.evaluate(()=>document.body.style.overflow)).not.toBe('hidden');
  await trigger.click(); await expect(dialog.getByLabel('Game',{exact:true})).toHaveValue('ALL');
  await page.keyboard.press('Escape');
  await page.evaluate(()=>document.documentElement.style.zoom='2');
  await trigger.click();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});
test('filters consumer rejection preserves applied view and allows explicit retry',async({page})=>{
  await filters(page);
  const trigger=page.getByRole('button',{name:'Filters & sort'});
  await page.getByLabel('Inject consumer failure (fixture only)').check();
  await trigger.click();
  const dialog=page.getByRole('dialog');
  await dialog.getByLabel('Game',{exact:true}).selectOption('MTG');
  await dialog.getByRole('button',{name:'Apply',exact:true}).click();
  await expect(dialog.getByRole('alert')).toContainText('not applied');
  await expect(dialog).toBeVisible();
  await expect(dialog.getByLabel('Game',{exact:true})).toHaveValue('MTG');
  await expect(page.getByRole('status',{name:'Applied'})).toContainText('ALL');
  await dialog.getByRole('button',{name:'Cancel',exact:true}).click();
  await page.getByLabel('Inject consumer failure (fixture only)').uncheck();
  await trigger.click();
  await dialog.getByLabel('Game',{exact:true}).selectOption('MTG');
  await dialog.getByRole('button',{name:'Apply',exact:true}).click();
  await expect(page.getByRole('status',{name:'Applied'})).toContainText('MTG');
  await page.getByLabel('Inject consumer failure (fixture only)').check();
  await page.getByRole('button',{name:'Clear filters',exact:true}).click();
  await expect(page.getByRole('alert')).toContainText('could not be cleared');
  await expect(page.getByRole('status',{name:'Applied'})).toContainText('MTG');
  await expect(trigger).toBeFocused();
  await expect(page.getByLabel('Search',{exact:true})).toHaveValue('unchanged search');
});
test('auth-ui unavailable disclosure, safe returns and Google stub',async({page})=>{
  await page.goto('/sign-in?returnTo=https%3A%2F%2Fevil.example%2F&reason=expired');
  await expect(page.getByRole('heading',{name:'Sign in',exact:true})).toBeVisible();
  await expect(page.getByText('Your session expired.',{exact:false})).toBeVisible();
  await page.getByRole('button',{name:'Continue with Google'}).click();
  await expect(page.locator('.auth-panel [role="alert"]')).toContainText('not configured');
  expect(page.url()).toContain('/sign-in');
  await expect(page.locator('input[type=password]')).toHaveCount(process.env.AUTH_PASSWORD_ENABLED==='false'?0:1);
  expect(await page.evaluate(()=>Object.keys(localStorage).length+Object.keys(sessionStorage).length)).toBe(0);
});
test('auth-ui password deployment-off hides every credential form',async({page})=>{
  test.skip(process.env.AUTH_PASSWORD_ENABLED!=='false','Executed in the separate deployment-off server run');
  for(const route of ['/sign-in','/register','/reset-password','/reset-password/confirm','/verify-email','/change-password']){
    await page.goto(route);
    await expect(page.locator('input')).toHaveCount(0);
    await expect(page.getByText('Email/password sign-in is unavailable for this deployment.',{exact:true})).toBeVisible();
  }
});
