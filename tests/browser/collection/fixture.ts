import {createRequire} from 'node:module';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import type {Page} from '@playwright/test';
const require=createRequire(import.meta.url);
const {buildSync}=require(createRequire(require.resolve('tsx')).resolve('esbuild')) as {
  buildSync:(options:{entryPoints:string[];bundle:boolean;write:boolean;outdir:string;platform:string;jsx:string;alias:Record<string,string>;define:Record<string,string>})=>{
    outputFiles:{text:string;path:string}[];
  };
};

export async function componentFixture(page:Page,entry:string,url:string){
  const out=buildSync({
    entryPoints:[entry],
    bundle:true,
    write:false,
    outdir:'test-results/f1-fixture',
    platform:'browser',
    jsx:'automatic',
    alias:{
      'next/navigation':path.resolve('tests/browser/collection/router-fixture.tsx'),
      'next/link':path.resolve('tests/browser/collection/router-fixture.tsx'),
    },
    define:{'process.env.NODE_ENV':'"production"'},
  }).outputFiles;
  const js=out.find((f)=>f.path.endsWith('.js'))?.text??'';
  const css=out.filter((f)=>f.path.endsWith('.css')).map((f)=>f.text).join('\n');
  const globalCss=readFileSync('app/globals.css','utf8');
  const html=`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>F1 component fixture</title><style>${globalCss}\n${css}</style></head><body><div id="fixture"></div><script>${js.replaceAll('</script','<\\/script')}</script></body></html>`;
  await page.route(`**${url}`,(route)=>route.fulfill({contentType:'text/html',body:html}));
  await page.goto(url);
}
