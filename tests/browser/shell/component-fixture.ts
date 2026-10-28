import {createRequire} from 'node:module';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import type {Page} from '@playwright/test';
const require=createRequire(import.meta.url);
const {buildSync}=require(createRequire(require.resolve('tsx')).resolve('esbuild')) as {buildSync:(options:unknown)=>{outputFiles:{text:string}[]}};
export async function componentFixture(page:Page,kind:'filter'|'auth'){
  const bundle=buildSync({entryPoints:[`tests/browser/shell/${kind}-harness.tsx`],bundle:true,write:false,platform:'browser',jsx:'automatic',alias:{'next/navigation':path.resolve('tests/browser/shell/router-fixture.tsx'),'next/link':path.resolve('tests/browser/shell/router-fixture.tsx')},define:{'process.env.NODE_ENV':'"production"'}}).outputFiles[0]!.text;
  await page.route('**/__f0_adequacy',route=>route.fulfill({contentType:'text/html',body:`<!doctype html><html lang="en"><head><title>Explicit production-component fixture</title><style>${readFileSync('app/globals.css','utf8')}</style></head><body><div id="fixture"></div><script>${bundle.replaceAll('</script','<\\/script')}</script></body></html>`}));
  await page.goto('/__f0_adequacy');
}
