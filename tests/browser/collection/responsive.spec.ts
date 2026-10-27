import {test,expect,type Page} from '@playwright/test';
import {componentFixture} from './fixture';
import path from 'node:path';

const VARIANT='20000000-0000-4000-8000-000000000001';
const lot=(id:string,condition:string,quantity:number,cost:unknown):unknown=>({
  id,variant_id:VARIANT,condition,quantity,cost,
  acquired_at:'2026-01-01T00:00:00.000Z',fifo_tie_id:'40000000-0000-4000-8000-000000000001',
  version:2,cost_version:1,
});
const state={
  stock_version:3,keep:4,
  lots:[
    lot('50000000-0000-4000-8000-000000000001','NM',2,{unit_cost:{amount_cents:'1000',currency:'USD'},cost_provenance:'RECORDED'}),
    lot('50000000-0000-4000-8000-000000000002','LP',3,{unit_cost:null,cost_provenance:'UNKNOWN'}),
    lot('50000000-0000-4000-8000-000000000003','NM',1,{unit_cost:{amount_cents:'0',currency:'USD'},cost_provenance:'RECORDED_ZERO'}),
  ],
  owned:6,offered:0,reserved:0,removable:2,retained:4,
};

async function render(page:Page){
  await page.route(/\/api\/collection\/lots\?variant_id=/,route=>route.fulfill({json:{ok:true,data:state}}));
  await componentFixture(page,'tests/browser/collection/lots-harness.tsx','/__f1_lots');
}

for(const width of [320,360,390,768,1440]){
  test(`lots responsive ${width} without horizontal overflow`,async({page})=>{
    await page.setViewportSize({width,height:800});
    await render(page);
    await expect(page.getByRole('heading',{name:'Lots for this card'})).toBeVisible();
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
    await page.screenshot({path:path.join(process.env.F1_EVIDENCE_DIR??'test-results',`lots-${width}.png`),fullPage:true});
  });
}

test('lots short viewport and 200% zoom preserve no horizontal overflow',async({page})=>{
  await page.setViewportSize({width:390,height:420});
  await render(page);
  await expect(page.getByRole('heading',{name:'Lots for this card'})).toBeVisible();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  await page.evaluate(()=>{document.documentElement.style.zoom='2';});
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  await page.screenshot({path:path.join(process.env.F1_EVIDENCE_DIR??'test-results','lots-short-zoom.png'),fullPage:true});
});

test('cost correction reveals keyboard-focusable form and rejects excess precision',async({page})=>{
  await render(page);
  const correct=page.getByRole('button',{name:'Correct cost'}).first();
  await correct.focus();
  await expect(correct).toBeFocused();
  await correct.click();
  await page.getByLabel('New unit cost (USD, blank = unknown)').fill('12.345');
  await page.getByLabel('Reason').fill('correction');
  await page.getByRole('button',{name:'Preview correction'}).click();
  await expect(page.getByRole('alert')).toContainText('at most two decimals');
});
