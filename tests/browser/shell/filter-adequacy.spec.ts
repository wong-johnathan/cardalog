import {test,expect,type Page} from '@playwright/test';
import {componentFixture} from './component-fixture';
const defaults={game:'ALL',sort:'name',finish:''};
async function applied(page:Page,value:typeof defaults,count:number){
  await expect(page.getByRole('status',{name:'Applied'})).toHaveText(JSON.stringify(value));
  await expect(page.locator('.filter-summary')).toContainText(` · ${count} ${count===1?'filter':'filters'}`);
}
const labels={game:'Game',sort:'Sort',finish:'Finish'};
test('filters synchronous close releases scroll and immediate reopen survives queued native close',async({page})=>{
  await componentFixture(page,'filter');
  await page.evaluate(()=>{document.body.style.overflow='auto';});
  await page.getByRole('button',{name:'Filters & sort'}).click();
  const result=await page.evaluate(()=>{
    const dialog=document.querySelector('dialog')!;
    (dialog.querySelector('button') as HTMLButtonElement).click();
    const afterClose=document.body.style.overflow;
    (document.querySelector('.filter-toolbar button') as HTMLButtonElement).click();
    return {afterClose,reopened:dialog.open};
  });
  expect(result).toEqual({afterClose:'auto',reopened:true});
  await expect(page.getByRole('dialog')).toBeVisible();
  expect(await page.evaluate(()=>document.body.style.overflow)).toBe('hidden');
  await page.keyboard.press('Escape');
  await expect.poll(()=>page.evaluate(()=>document.body.style.overflow)).toBe('auto');
});
async function choices(page:Page,value:typeof defaults){for(const field of ['game','sort','finish'] as const)await page.getByRole('dialog').getByLabel(labels[field],{exact:true}).selectOption(value[field]);}
test('filters full predicates, counts, Reset commit and all discard paths have no callbacks',async({page})=>{
  await componentFixture(page,'filter');
  const trigger=page.getByRole('button',{name:'Filters & sort'}), dialog=page.getByRole('dialog');
  const selected={game:'MTG',sort:'recent',finish:'foil'};
  await trigger.click();await choices(page,selected);await dialog.getByRole('button',{name:'Apply',exact:true}).click();
  await applied(page,selected,2);
  for(const discard of ['Close','Cancel','Escape','backdrop']){
    await trigger.click();await choices(page,{game:'LORCANA',sort:'name',finish:''});
    if(discard==='Escape')await page.keyboard.press('Escape');
    else if(discard==='backdrop')await page.mouse.click(5,5);
    else await dialog.getByRole('button',{name:discard,exact:true}).click();
    await expect(dialog).not.toBeVisible();await expect(trigger).toBeFocused();await applied(page,selected,2);
    await expect(page.getByRole('status',{name:'Consumer calls'})).toHaveText('{"apply":1,"clear":0}');
    await trigger.click();
    for(const field of ['game','sort','finish'] as const)await expect(dialog.getByLabel(labels[field],{exact:true})).toHaveValue(selected[field]);
    await page.keyboard.press('Escape');
  }
  await page.getByRole('button',{name:'Clear filters',exact:true}).click();await applied(page,{...defaults,sort:'recent'},0);
  await expect(page.getByLabel('Search',{exact:true})).toHaveValue('unchanged search');
  await expect(page.getByRole('button',{name:'Clear filters',exact:true})).toHaveCount(0);
  await page.getByRole('button',{name:'External applied update'}).click();
  await trigger.click();await dialog.getByRole('button',{name:'Reset',exact:true}).click();
  for(const field of ['game','sort','finish'] as const)await expect(dialog.getByLabel(labels[field],{exact:true})).toHaveValue(defaults[field]);
  await applied(page,{game:'POKEMON',sort:'recent',finish:'foil'},2);
  await expect(page.getByRole('status',{name:'Consumer calls'})).toHaveText('{"apply":1,"clear":1}');
  await dialog.getByRole('button',{name:'Apply',exact:true}).click();await applied(page,defaults,0);
});

test('filters Enter and Space, full focus traversal at 899/900 both directions and unmount unlock',async({page})=>{
  await page.setViewportSize({width:899,height:420});await componentFixture(page,'filter');
  await page.evaluate(()=>{document.body.style.minHeight='2000px';document.body.style.overflow='auto';window.scrollTo(0,150);});
  const trigger=page.getByRole('button',{name:'Filters & sort'}),dialog=page.getByRole('dialog');
  await trigger.focus();await page.keyboard.press('Enter');
  await expect(dialog.getByRole('button',{name:'Close',exact:true})).toBeFocused();
  await choices(page,{game:'LORCANA',sort:'recent',finish:'foil'});
  for(const width of [899,900,899,900]){
    await page.setViewportSize({width,height:420});
    await expect(dialog.getByLabel('Game',{exact:true})).toHaveValue('LORCANA');
    const controls=dialog.locator('button,select');
    await controls.first().focus();
    for(const reverse of [false,true]){
      const n=await controls.count();
      for(let i=0;i<n;i++){
        const index=reverse?(n-i)%n:i;
        await expect(controls.nth(index)).toBeFocused();
        const bounds=await controls.nth(index).evaluate(el=>{const r=el.getBoundingClientRect();const b=el.closest('.dialog-body')?.getBoundingClientRect();return {top:r.top,bottom:r.bottom,left:r.left,right:r.right,min:b?.top??0,max:b?.bottom??innerHeight,width:innerWidth};});
        expect(bounds.top).toBeGreaterThanOrEqual(bounds.min);expect(bounds.bottom).toBeLessThanOrEqual(bounds.max);expect(bounds.left).toBeGreaterThanOrEqual(0);expect(bounds.right).toBeLessThanOrEqual(bounds.width);
        await page.keyboard.press(reverse?'Shift+Tab':'Tab');
      }
      await expect(controls.first()).toBeFocused();
    }
    const box=await dialog.boundingBox();
    expect(width<900?Math.abs(420-box!.y-box!.height):Math.abs(box!.y-(420-box!.y-box!.height))).toBeLessThan(2);
  }
  const before=await page.evaluate(()=>scrollY);await page.mouse.move(3,3);await page.mouse.wheel(0,300);
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  expect(await page.evaluate(()=>scrollY)).toBe(before);
  await page.keyboard.press('Escape');await expect(trigger).toBeFocused();
  expect(await page.evaluate(()=>scrollY)).toBe(before);
  await page.keyboard.press('Space');await expect(dialog).toBeVisible();
  await page.evaluate(()=>window.unmountFilters());
  expect(await page.evaluate(()=>document.body.style.overflow)).toBe('auto');
  await expect(page.locator('dialog')).toHaveCount(0);
});

test('filters deferred Apply/Clear lock children, double activation, reject/retry and unmount',async({page})=>{
  await componentFixture(page,'filter');
  await page.getByLabel('Defer consumer (fixture only)').check();
  const trigger=page.getByRole('button',{name:'Filters & sort'}),dialog=page.getByRole('dialog');
  await trigger.click();await choices(page,{game:'MTG',sort:'recent',finish:'foil'});
  await dialog.getByRole('button',{name:'Apply',exact:true}).evaluate(el=>{(el as HTMLButtonElement).click();(el as HTMLButtonElement).click();});
  await expect(page.getByRole('status',{name:'Consumer calls'})).toHaveText('{"apply":1,"clear":0}');
  await expect(dialog.getByLabel('Sort',{exact:true})).toBeDisabled();await expect(dialog.getByLabel('Finish',{exact:true})).toBeDisabled();
  await expect(dialog.getByRole('button',{name:'Close',exact:true})).toBeFocused();
  await dialog.getByLabel('Sort',{exact:true}).evaluate(el=>(el as HTMLElement).focus());
  await expect(dialog.getByRole('button',{name:'Close',exact:true})).toBeFocused();
  await expect(dialog.getByLabel('Sort',{exact:true})).toHaveValue('recent');
  await page.keyboard.press('Tab');await expect(dialog.getByRole('button',{name:'Close',exact:true})).toBeFocused();
  await page.keyboard.press('Escape');await expect(dialog).toBeVisible();await applied(page,defaults,0);
  await page.evaluate(()=>window.filterPending!.reject());await expect(dialog.getByRole('alert')).toContainText('not applied');
  await expect(dialog.getByLabel('Game',{exact:true})).toHaveValue('MTG');
  await dialog.getByRole('button',{name:'Apply',exact:true}).click();
  await expect(page.getByRole('status',{name:'Consumer calls'})).toHaveText('{"apply":2,"clear":0}');
  await page.evaluate(()=>window.filterPending!.resolve());await expect(dialog).not.toBeVisible();await applied(page,{game:'MTG',sort:'recent',finish:'foil'},2);
  const clear=page.getByRole('button',{name:'Clear filters',exact:true});
  await clear.evaluate(el=>{(el as HTMLButtonElement).click();(el as HTMLButtonElement).click();});
  await expect(page.getByRole('status',{name:'Consumer calls'})).toHaveText('{"apply":2,"clear":1}');
  await expect(trigger).toHaveAttribute('aria-disabled','true');await expect(trigger).toBeFocused();
  await applied(page,{game:'MTG',sort:'recent',finish:'foil'},2);
  await page.evaluate(()=>window.filterPending!.reject());await expect(page.getByRole('alert')).toContainText('could not be cleared');
  await clear.click();await expect(page.getByRole('status',{name:'Consumer calls'})).toHaveText('{"apply":2,"clear":2}');
  await page.evaluate(()=>window.filterPending!.resolve());await applied(page,{...defaults,sort:'recent'},0);
  await page.getByRole('button',{name:'External applied update'}).click();await trigger.click();
  await expect(dialog.getByLabel('Game',{exact:true})).toHaveValue('POKEMON');
  await choices(page,{game:'LORCANA',sort:'name',finish:''});
  // Consumer state can change independently while a draft is open. It must
  // remain separately labelled, not silently replace the user's draft.
  await page.getByRole('button',{name:'External applied update'}).evaluate(el=>(el as HTMLButtonElement).click());
  await applied(page,{game:'GA',sort:'recent',finish:'foil'},2);
  await expect(dialog.getByLabel('Game',{exact:true})).toHaveValue('LORCANA');
  await dialog.getByRole('button',{name:'Apply',exact:true}).click();
  await page.evaluate(()=>{window.unmountFilters();window.filterPending!.resolve();});
  await expect(page.locator('dialog')).toHaveCount(0);expect(await page.evaluate(()=>document.body.style.overflow)).not.toBe('hidden');
});
