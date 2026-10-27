import {test,expect,type Route} from '@playwright/test';
import {componentFixture} from './component-fixture';
const user={id:'10000000-0000-4000-8000-000000000001',display_name:'Synthetic session',operator:true,email_verified:true,has_password:true,google_linked:false};
const signed={ok:true,data:{authenticated:true,user}};
const anonymous={ok:true,data:{authenticated:false,password_auth_enabled:true}};
async function refresh(page:import('@playwright/test').Page,event='cardalog-auth-changed'){
  await page.evaluate(event=>window.dispatchEvent(new Event(event)),event);
}
test('session delayed and out-of-order responses: latest expiry wins, late private payload stays hidden',async({page})=>{
  const requests:Route[]=[];
  await page.route('**/api/auth/session',route=>{requests.push(route);});
  await componentFixture(page,'auth');
  await expect.poll(()=>requests.length).toBe(1);
  await expect(page.getByText('Checking your session…')).toHaveCount(3);
  await requests[0]!.fulfill({json:signed});await expect(page.getByText('Private fixture content',{exact:true})).toBeVisible();
  await refresh(page);await expect.poll(()=>requests.length).toBe(2);
  await refresh(page);await expect.poll(()=>requests.length).toBe(3);
  await requests[2]!.fulfill({json:anonymous});await expect(page.getByText('Sign in to view this private area.',{exact:false})).toHaveCount(3);
  const late=page.waitForResponse('**/api/auth/session');await requests[1]!.fulfill({json:signed});await late;
  // A following animation frame observes React's committed result, not just transport completion.
  await page.evaluate(()=>new Promise(requestAnimationFrame));
  await expect(page.getByText('Private fixture content',{exact:true})).toHaveCount(0);await expect(page.getByRole('link',{name:'Operator reports'})).toHaveCount(0);
  await refresh(page);await expect.poll(()=>requests.length).toBe(4);
  await refresh(page);await expect.poll(()=>requests.length).toBe(5);
  await requests[4]!.fulfill({json:signed});await expect(page.getByRole('link',{name:'Operator reports'})).toBeVisible();
  const stale=page.waitForResponse('**/api/auth/session');await requests[3]!.fulfill({json:anonymous});await stale;await page.evaluate(()=>new Promise(requestAnimationFrame));
  await expect(page.getByText('Private fixture content',{exact:true})).toBeVisible();
});
test('session malformed and disabled responses fail closed, retry and focus/visibility refresh recover',async({page})=>{
  let response:unknown=signed;let status=200;let reads=0;
  await page.route('**/api/auth/session',route=>{reads++;return route.fulfill({status,json:response});});
  await componentFixture(page,'auth');await expect(page.getByText('Private fixture content',{exact:true})).toBeVisible();
  for(const failure of [{status:200,body:{ok:true,data:{authenticated:true,user:{...user,operator:'true'}}}},{status:403,body:{ok:false,error:{code:'FORBIDDEN'}}}]){
    status=failure.status;response=failure.body;await refresh(page);
    await expect(page.getByText('Access could not be checked.',{exact:false})).toHaveCount(3);
    await expect(page.getByRole('link',{name:'Operator reports'})).toHaveCount(0);
    response=signed;status=200;await page.getByRole('button',{name:'Retry access check'}).first().click();
    await expect(page.getByText('Private fixture content',{exact:true})).toBeVisible();
  }
  response=anonymous;await refresh(page,'focus');await expect(page.getByText('Sign in to view this private area.',{exact:false})).toHaveCount(3);
  const before=reads;response=signed;
  await page.evaluate(()=>{Object.defineProperty(document,'visibilityState',{configurable:true,value:'hidden'});document.dispatchEvent(new Event('visibilitychange'));});
  await page.evaluate(()=>new Promise(requestAnimationFrame));expect(reads).toBe(before);
  await page.evaluate(()=>{Object.defineProperty(document,'visibilityState',{configurable:true,value:'visible'});document.dispatchEvent(new Event('visibilitychange'));});
  await expect(page.getByText('Private fixture content',{exact:true})).toBeVisible();expect(reads).toBe(before+1);
});
test('session unmount during flight invalidates response and removes refresh listeners',async({page})=>{
  const requests:Route[]=[];const errors:string[]=[];page.on('pageerror',e=>errors.push(e.message));
  await page.route('**/api/auth/session',route=>{requests.push(route);});
  await componentFixture(page,'auth');await expect.poll(()=>requests.length).toBe(1);
  await page.evaluate(()=>{(window as unknown as {unmountSession:()=>void}).unmountSession();});
  const done=page.waitForResponse('**/api/auth/session');await requests[0]!.fulfill({json:signed});await done;
  await refresh(page);await refresh(page,'focus');await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
  await page.evaluate(()=>new Promise(requestAnimationFrame));expect(requests).toHaveLength(1);
  await expect(page.locator('#fixture')).toBeEmpty();expect(errors).toEqual([]);
});
