import {test,expect} from '@playwright/test';
import {componentFixture} from './component-fixture';
for(const operation of ['Apply','Clear'] as const){
  test(`filters unmount during deferred ${operation} restores exact prior scroll style without late DOM`,async({page})=>{
    const errors:string[]=[];page.on('pageerror',e=>errors.push(e.message));
    await componentFixture(page,'filter');
    await page.evaluate(()=>{document.body.style.overflow='auto';});
    await page.getByRole('button',{name:'External applied update'}).click();
    await page.getByLabel('Defer consumer (fixture only)').check();
    if(operation==='Apply'){
      await page.getByRole('button',{name:'Filters & sort'}).click();
      await page.getByRole('button',{name:'Apply',exact:true}).click();
      expect(await page.evaluate(()=>document.body.style.overflow)).toBe('hidden');
    }else await page.getByRole('button',{name:'Clear filters',exact:true}).click();
    await page.evaluate(()=>{window.unmountFilters();window.filterPending!.reject();});
    await page.evaluate(()=>new Promise(requestAnimationFrame));
    expect(await page.evaluate(()=>document.body.style.overflow)).toBe('auto');
    await expect(page.locator('#fixture')).toBeEmpty();expect(errors).toEqual([]);
  });
}
