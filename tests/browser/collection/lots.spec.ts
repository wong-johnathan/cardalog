import {test,expect,type Page} from '@playwright/test';
import {componentFixture} from './fixture';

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

async function render(page:Page,lots:unknown=state){
  await page.route(/\/api\/collection\/lots\?variant_id=/,route=>{
    if(route.request().method()==='GET')return route.fulfill({json:{ok:true,data:lots}});
    return route.fulfill({json:{ok:true,data:{receipt_id:'60000000-0000-4000-8000-000000000001',accepted:{},current:lots}}});
  });
  await componentFixture(page,'tests/browser/collection/lots-harness.tsx','/__f1_lots');
}

test('lot table distinguishes recorded, unknown and recorded-zero costs',async({page})=>{
  await render(page);
  await expect(page.getByRole('heading',{name:'Lots for this card'})).toBeVisible();
  const table=page.getByRole('table');
  await expect(table.getByText('$10.00',{exact:true})).toBeVisible();
  await expect(table.getByText('Recorded cost',{exact:true})).toBeVisible();
  await expect(table.getByText('Cost unknown',{exact:true})).toBeVisible();
  await expect(table.getByText('Recorded $0.00',{exact:true})).toBeVisible();
  await expect(table.getByText('Lightly Played',{exact:true})).toBeVisible();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
});

test('add form rejects malformed cost and never posts; blank, zero and positive parse distinctly',async({page})=>{
  const posts:string[]=[];
  await page.route(/\/api\/collection\/lots/,route=>{
    if(route.request().method()==='POST'){posts.push(route.request().postData()!);return route.fulfill({json:{ok:true,data:{receipt_id:'60000000-0000-4000-8000-000000000001',accepted:{},current:state}}});}
    return route.fulfill({json:{ok:true,data:state}});
  });
  await componentFixture(page,'tests/browser/collection/lots-harness.tsx','/__f1_lots');
  const cost=page.getByLabel('Unit cost (USD, blank = unknown)');
  // malformed -> client-side validation error, no request
  await cost.fill('abc');await page.getByRole('button',{name:'Add copies'}).click();
  await expect(page.getByRole('alert')).toContainText('at most two decimals');
  expect(posts).toHaveLength(0);
  // blank -> UNKNOWN
  await cost.fill('');await page.getByRole('button',{name:'Add copies'}).click();
  await expect.poll(()=>posts.length).toBe(1);
  expect(JSON.parse(posts[0]!).cost).toEqual({unit_cost:null,cost_provenance:'UNKNOWN'});
  // zero -> RECORDED_ZERO
  await cost.fill('0');await page.getByRole('button',{name:'Add copies'}).click();
  await expect.poll(()=>posts.length).toBe(2);
  expect(JSON.parse(posts[1]!).cost).toEqual({unit_cost:{amount_cents:'0',currency:'USD'},cost_provenance:'RECORDED_ZERO'});
  // positive -> RECORDED with exact cents
  await cost.fill('10.50');await page.getByRole('button',{name:'Add copies'}).click();
  await expect.poll(()=>posts.length).toBe(3);
  expect(JSON.parse(posts[2]!).cost).toEqual({unit_cost:{amount_cents:'1050',currency:'USD'},cost_provenance:'RECORDED'});
});

test('pending add locks cost until the response and refresh settle',async({page})=>{
  let release!:()=>void;
  const pending=new Promise<void>(resolve=>{release=resolve;});
  const posts:unknown[]=[];
  await page.route(/\/api\/collection\/lots/,async route=>{
    if(route.request().method()==='POST'){
      posts.push(route.request().postDataJSON());
      await pending;
      return route.fulfill({json:{ok:true,data:{receipt_id:'60000000-0000-4000-8000-000000000001',accepted:{},current:state}}});
    }
    return route.fulfill({json:{ok:true,data:state}});
  });
  await componentFixture(page,'tests/browser/collection/lots-harness.tsx','/__f1_lots');
  const cost=page.getByLabel('Unit cost (USD, blank = unknown)');
  await page.getByRole('button',{name:'Add copies'}).click();
  await expect.poll(()=>posts.length).toBe(1);
  await expect(cost).toBeDisabled();
  release();
  await expect(page.getByRole('button',{name:'Add copies',exact:true})).toBeEnabled();
  await expect(cost).toBeEnabled();
  await cost.fill('0');
  await page.getByRole('button',{name:'Add copies',exact:true}).click();
  await expect.poll(()=>posts.length).toBe(2);
  expect(posts[1]).toMatchObject({cost:{unit_cost:{amount_cents:'0',currency:'USD'},cost_provenance:'RECORDED_ZERO'}});
});

test('trim preview discloses retained/reserved/removable counts and cancel discards',async({page})=>{
  await render(page);
  const trim=await page.route(/\/api\/collection\/preview$/,route=>route.fulfill({json:{ok:true,data:{
    operation:'TRIM',variant_id:VARIANT,stock_version:3,owned:6,keep:4,offered:0,reserved:0,removable:2,retained:4,
    allocations:[],preview_token:'tok',expires_at:'2026-01-01T00:15:00.000Z',
  }}}));
  await page.getByLabel('Operation').selectOption('TRIM');
  await page.getByRole('button',{name:'Preview',exact:true}).click();
  await expect(page.getByRole('status',{name:'Preview result'})).toContainText('removable 2');
  await expect(page.getByRole('status',{name:'Preview result'})).toContainText('retained 4');
  await page.getByRole('button',{name:'Cancel',exact:true}).click();
  await expect(page.getByRole('status',{name:'Preview result'})).toHaveCount(0);
  void trim;
});
