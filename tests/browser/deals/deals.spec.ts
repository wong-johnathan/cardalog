import {test,expect,type Page} from '@playwright/test';
import {componentFixture} from '../collection/fixture';

const RES='30000000-0000-4000-8000-000000000001';
const buyer=(overrides:Record<string,unknown>={})=>({
  reservation_id:RES,status:'PENDING',version:1,quantity:3,agreed_unit_price_cents:'2500',
  condition:'NM',sold_at:'2026-01-01T00:00:00.000Z',due_at:'2026-01-31T00:00:00.000Z',
  completed_cause:null,acquisition:null,...overrides,
});
const seller=(overrides:Record<string,unknown>={})=>({
  reservation_id:RES,listing_id:'31000000-0000-4000-8000-000000000001',
  variant_id:'32000000-0000-4000-8000-000000000001',condition:'NM',quantity:3,
  agreed_unit_price_cents:'2500',status:'PENDING',sold_at:'2026-01-01T00:00:00.000Z',
  due_at:'2026-01-31T00:00:00.000Z',version:1,
  current_revision:{revision_id:'33000000-0000-4000-8000-000000000001',revision_no:1,
    quantity:3,agreed_unit_price_cents:'2500',effective_cost_total_cents:'4000',
    recorded_quantity:2,defaulted_quantity:1,cause:'RESERVE',accepted_at:'2026-01-01T00:00:00.000Z'},
  ...overrides,
});

async function render(page:Page,data:unknown){
  await page.route(/\/api\/transactions\/status/,route=>route.fulfill({json:{ok:true,data}}));
  await componentFixture(page,'tests/browser/deals/transaction-harness.tsx','/__f1_transaction');
}

test('buyer pending view shows agreed terms and never seller cost or lots',async({page})=>{
  await render(page,buyer());
  await expect(page.getByText('Status: Pending',{exact:true})).toBeVisible();
  await expect(page.getByText('$25.00',{exact:true})).toBeVisible();
  await expect(page.getByText('$75.00',{exact:true})).toBeVisible();
  await expect(page.getByText('Near Mint',{exact:true})).toBeVisible();
  await expect(page.getByRole('button',{name:'Confirm purchase'})).toBeVisible();
  await expect(page.getByRole('button',{name:'Cancel',exact:true})).toBeVisible();
  // no seller-private cost/allocated-copy wording reaches the buyer
  await expect(page.getByText('Allocated cost',{exact:true})).toHaveCount(0);
  await expect(page.getByText(/Effective cost/i)).toHaveCount(0);
  await expect(page.getByText(/Recorded-cost copies/i)).toHaveCount(0);
});

test('buyer completed view shows own acquisition at agreed price, never seller basis',async({page})=>{
  await render(page,buyer({status:'COMPLETED',completed_cause:'BUYER',acquisition:{
    transfer_id:'34000000-0000-4000-8000-000000000001',variant_id:'32000000-0000-4000-8000-000000000001',
    condition:'NM',quantity:3,unit_cost_cents:'2500',completed_at:'2026-01-02T00:00:00.000Z',
  }}));
  await expect(page.getByText('Status: Completed',{exact:true})).toBeVisible();
  await expect(page.getByRole('heading',{name:'Your acquisition'})).toBeVisible();
  await expect(page.getByText(/Added to your collection at the agreed price/)).toBeVisible();
  await expect(page.getByText(/Allocated cost/)).toHaveCount(0);
});

test('seller pending view shows allocated cost reconciliation and no buyer confirm',async({page})=>{
  await render(page,seller());
  await expect(page.getByRole('heading',{name:'Allocated cost'})).toBeVisible();
  await expect(page.getByText('$40.00',{exact:true})).toBeVisible();
  await expect(page.getByText(/Recorded-cost copies/)).toBeVisible();
  await expect(page.getByText(/Defaulted-cost copies/)).toBeVisible();
  await expect(page.getByText(/effective \$0\.00 \(defaulted\)/i)).toBeVisible();
  await expect(page.getByRole('button',{name:'Confirm purchase'})).toHaveCount(0);
});

test('buyer cancel posts expected version and releases without transfer',async({page})=>{
  const cancels:string[]=[];
  await page.route(/\/api\/transactions\/status/,route=>route.fulfill({json:{ok:true,data:buyer()}}));
  await page.route(/\/api\/transactions\/.+\/cancel/,route=>{cancels.push(route.request().postData()!);return route.fulfill({json:{ok:true,data:{}}});});
  await componentFixture(page,'tests/browser/deals/transaction-harness.tsx','/__f1_transaction');
  await page.getByRole('button',{name:'Cancel',exact:true}).click();
  await expect.poll(()=>cancels.length).toBe(1);
  const body=JSON.parse(cancels[0]!);
  expect(body).toMatchObject({reservation_id:RES,expected_version:1});
  expect(typeof body.idempotency_key).toBe('string');
});
