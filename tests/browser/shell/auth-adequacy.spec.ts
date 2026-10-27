import {test,expect,type Page} from '@playwright/test';
const user={id:'10000000-0000-4000-8000-000000000001',display_name:'Synthetic user',operator:false,email_verified:true,has_password:true,google_linked:false};
const cases=[
  {route:'/sign-in',endpoint:'login',payload:{email:'synthetic@example.invalid',password:'fixture-only-password'},data:{},message:''},
  {route:'/register',endpoint:'register',payload:{display_name:'Synthetic',email:'synthetic@example.invalid',password:'fixture-only-password'},data:{},message:''},
  {route:'/reset-password',endpoint:'reset-request',payload:{email:'synthetic@example.invalid'},data:{accepted:true},message:'Request accepted.'},
  {route:'/reset-password/confirm',endpoint:'reset-confirm',payload:{token:'fixture-only-token',new_password:'fixture-only-password'},data:{reset:true},message:'Password updated.'},
  {route:'/change-password',endpoint:'change',payload:{current_password:'fixture-only-password',new_password:'fixture-only-new-password'},data:{changed:true},message:'Password updated.'},
  {route:'/verify-email',endpoint:'verify',payload:{token:'fixture-only-token'},data:{email_verified:true},message:'Your email is verified.'},
] as const;
async function fill(page:Page,payload:object){for(const [key,value] of Object.entries(payload))await page.locator(`input[name="${key}"]`).fill(value);}
async function cleared(page:Page){for(const field of await page.locator('input[type="password"],input[name="token"]').all())await expect(field).toHaveValue('');}
for(const item of cases){
  test(`auth-ui ${item.endpoint} exact mapping, deferred duplicate guard and fixture-confirmed success`,async({page})=>{
    test.skip(process.env.AUTH_PASSWORD_ENABLED==='false','Requires enabled presentation only; all auth requests intercepted, NOT B2 integration');
    let confirmed=false,reads=0,writes=0;let release:()=>void=()=>{};
    const pending=new Promise<void>(resolve=>{release=resolve;});
    await page.route('**/api/auth/session',route=>{reads++;return route.fulfill({json:{ok:true,data:confirmed?{authenticated:true,user}:{authenticated:false,password_auth_enabled:true}}});});
    await page.route('**/api/auth/password/**',async route=>{
      writes++;expect(new URL(route.request().url()).pathname).toBe(`/api/auth/password/${item.endpoint}`);
      expect(route.request().method()).toBe('POST');expect(route.request().postDataJSON()).toEqual(item.payload);
      await pending;confirmed=true;await route.fulfill({json:{ok:true,data:item.data}});
    });
    await page.route('**/collection',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><title>Fixture destination</title><h1>Safe destination fixture, not collection implementation</h1>'}));
    await page.goto(`${item.route}?returnTo=%2Fcollection`);await fill(page,item.payload);
    await page.locator('.auth-panel form').evaluate(el=>{(el as HTMLFormElement).requestSubmit();(el as HTMLFormElement).requestSubmit();});
    await expect.poll(()=>writes).toBe(1);await expect(page.locator('.auth-panel form')).toHaveAttribute('aria-busy','true');
    for(const input of await page.locator('.auth-panel form input').all())await expect(input).toBeDisabled();
    release();
    if(item.endpoint==='login'||item.endpoint==='register'){
      await expect(page).toHaveURL(/\/collection$/);await expect(page.getByRole('heading')).toContainText('Safe destination fixture');
    }else{
      await expect(page.locator('.auth-panel [role="status"]')).toContainText(item.message);await expect(page.locator('.auth-panel [role="status"]')).toBeFocused();await cleared(page);
    }
    expect(writes).toBe(1);expect(reads).toBeGreaterThanOrEqual(2);
    expect(await page.evaluate(()=>Object.keys(localStorage).length+Object.keys(sessionStorage).length)).toBe(0);
  });
  test(`auth-ui ${item.endpoint} rejects false success and clears credentials`,async({page})=>{
    test.skip(process.env.AUTH_PASSWORD_ENABLED==='false','Enabled presentation fixture');
    await page.route('**/api/auth/session',route=>route.fulfill({json:{ok:true,data:{authenticated:false,password_auth_enabled:true}}}));
    await page.route('**/api/auth/password/**',route=>route.fulfill({json:{ok:true,data:{}}}));
    await page.goto(item.route);await fill(page,item.payload);await page.locator('.auth-panel button[type="submit"]').click();
    await expect(page.locator('.auth-panel [role="alert"]')).toContainText('could not be confirmed');
    await expect(page.locator('.auth-panel [role="status"]')).toHaveCount(0);await cleared(page);expect(new URL(page.url()).pathname).toBe(item.route);
  });
}
test('auth-ui network/non-JSON/forbidden/validation failures, disabled disclosure and explicit retry',async({page})=>{
  test.skip(process.env.AUTH_PASSWORD_ENABLED==='false','Enabled presentation fixture');
  await page.route('**/api/auth/session',route=>route.fulfill({json:{ok:true,data:{authenticated:false,password_auth_enabled:true}}}));
  let fault='network',writes=0;
  await page.route('**/api/auth/password/reset-confirm',route=>{writes++;return fault==='network'?route.abort('failed'):fault==='non-json'?route.fulfill({status:502,contentType:'text/html',body:'upstream unavailable'}):route.fulfill({status:403,json:{ok:false,error:{code:fault}}});});
  await page.goto('/reset-password/confirm?reason=disabled');await expect(page.getByText('This account is unavailable. Protected actions are blocked.')).toBeVisible();
  for(const next of ['network','non-json','FORBIDDEN','VALIDATION']){
    fault=next;await fill(page,cases[3].payload);await page.locator('.auth-panel button[type="submit"]').click();
    await expect(page.locator('.auth-panel [role="alert"]')).toContainText(next==='FORBIDDEN'?'stale security token':next==='VALIDATION'?'not accepted':'No successful change is assumed');
    await cleared(page);await expect(page.locator('.auth-panel [role="alert"]')).toBeFocused();
  }
  expect(writes).toBe(4);await page.reload();await cleared(page);expect(writes).toBe(4);
});
