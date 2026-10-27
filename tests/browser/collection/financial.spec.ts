import {test,expect} from '@playwright/test';
import {componentFixture} from './fixture';

function valuation(overrides:Partial<Record<string,unknown>>={}){
  return {status:'COMPLETE',current_value:{amount_cents:'10500',currency:'USD'},stale_value:null,total_quantity:7,priced_quantity:7,stale_quantity:0,unvalued_quantity:0,references:[],...overrides};
}

async function render(page:import('@playwright/test').Page,v:unknown){
  await page.addInitScript(v=>{window.__valuation=v;},v);
  await componentFixture(page,'tests/browser/collection/finance-harness.tsx','/__f1_finance');
}

test('complete valuation shows current USD value with full priced coverage',async({page})=>{
  await render(page,valuation());
  await expect(page.getByRole('heading',{name:'Current TCG inventory value (USD)'})).toBeVisible();
  await expect(page.getByText('$105.00',{exact:true})).toBeVisible();
  await expect(page.getByRole('status',{name:'Valuation status'})).toContainText('Complete valuation · 7 of 7 copies priced');
});

test('partial valuation distinguishes unvalued copies as not zero',async({page})=>{
  await render(page,valuation({status:'PARTIAL',current_value:{amount_cents:'7500',currency:'USD'},priced_quantity:5,unvalued_quantity:2}));
  await expect(page.getByRole('status',{name:'Valuation status'})).toContainText('5 of 7 copies priced');
  await expect(page.getByText(/2 copies not valued/)).toBeVisible();
  await expect(page.getByText(/not zero/)).toBeVisible();
});

test('nonempty unpriced inventory shows unavailable, never USD 0',async({page})=>{
  await render(page,valuation({status:'UNAVAILABLE',current_value:null,priced_quantity:0,stale_quantity:0,unvalued_quantity:3,total_quantity:3}));
  await expect(page.getByText('Unavailable',{exact:true})).toBeVisible();
  await expect(page.getByRole('status',{name:'Valuation status'})).toContainText('0 of 3 copies priced');
  await expect(page.getByText(/no USD total is shown/)).toBeVisible();
  await expect(page.getByText('$0.00')).toHaveCount(0);
});

test('empty inventory is labelled empty with no fabricated total',async({page})=>{
  await render(page,valuation({status:'EMPTY',current_value:null,total_quantity:0,priced_quantity:0}));
  await expect(page.getByRole('status',{name:'Valuation status'})).toContainText('Empty inventory · 0 of 0 copies priced');
});

test('stale reference is shown separately as a dated estimate, never current',async({page})=>{
  await render(page,valuation({status:'PARTIAL',stale_value:{amount_cents:'3000',currency:'USD'},stale_quantity:2,priced_quantity:5,unvalued_quantity:0}));
  await expect(page.getByText(/Stale reference shown separately/)).toBeVisible();
  await expect(page.getByText(/\$30\.00 for 2 copies/)).toBeVisible();
  await expect(page.getByText(/never counted as current/)).toBeVisible();
});

test('realized gross P/L is honestly disclosed as not exposed by the read model',async({page})=>{
  await render(page,valuation());
  await expect(page.getByRole('heading',{name:'Realized gross trading P/L (USD)'})).toBeVisible();
  await expect(page.getByText(/not shown here yet/)).toBeVisible();
});
