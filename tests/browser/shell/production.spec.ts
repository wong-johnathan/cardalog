import {test,expect} from '@playwright/test';
import path from 'node:path';

const user={id:'10000000-0000-4000-8000-000000000001',display_name:'Synthetic operator',operator:true,email_verified:true,has_password:true,google_linked:false};
test('production root wires contextual operator entry and fails closed on authority loss',async({page})=>{
  let data:unknown={authenticated:true,user:{...user,operator:false}};
  let reads=0;
  await page.route('**/api/auth/session',route=>{reads++;return route.fulfill({json:{ok:true,data}});});
  await page.goto('/');
  const primary=page.getByRole('navigation',{name:'Primary'}).getByRole('link');
  const operator=page.getByRole('link',{name:'Operator reports'});
  await expect.poll(()=>reads).toBe(1);
  await expect(primary).toHaveCount(5);await expect(operator).toHaveCount(0);
  for(const next of [{authenticated:true,user},{authenticated:false,password_auth_enabled:true},{authenticated:true,user},{authenticated:true,user:{...user,operator:'true'}}]){
    data=next;
    const response=page.waitForResponse('**/api/auth/session');
    await page.evaluate(()=>window.dispatchEvent(new Event('cardalog-auth-changed')));await response;
    await expect(operator).toHaveCount(next.authenticated===true && next.user?.operator===true?1:0);
    await expect(primary).toHaveCount(5);
    if(next.authenticated===true && next.user?.operator===true){await expect(operator).toBeVisible();await page.screenshot({path:path.join(process.env.F0_EVIDENCE_DIR??'test-results','shell-operator-production.png')});}
  }
});
