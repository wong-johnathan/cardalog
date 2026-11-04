import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { withSuiteGate, waitForQuietWindow } from '../../../scripts/run-suite.mjs';
import { withDisposablePostgres } from '../../../scripts/disposable-postgres.mjs';
import { runChild } from '../../../scripts/run-child.mjs';
const sha=execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim();
const audit=[];
function visit(v){if(Array.isArray(v))return v.forEach(visit);if(v&&typeof v==='object'){if(v.path?.endsWith('/migration.sql')&&v.sha256){const hash=createHash('sha256').update(readFileSync(v.path)).digest('hex');if(hash!==v.sha256)throw new Error('HISTORICAL_DRIFT '+v.path);audit.push({path:v.path,sha256:hash});}else Object.values(v).forEach(visit);}}
visit(JSON.parse(readFileSync('docs/b8/PREREQUISITES.json','utf8')));
const migrations=readdirSync('prisma/migrations').filter(x=>/^\d/.test(x)).sort();
if(audit.length!==24||migrations.length!==25||new Set(migrations.map(x=>x.slice(8,12))).size!==25)throw new Error('MIGRATION_COUNT_OR_NUMBER_COLLISION');
const heads=['8aae5dbc5709bdbfcc4847853ffdc9ef562336e3','9fa90553cd760fc087fff821569b21e996048eee','f7410c450ecb8e0239c10c48a33dba168a693f45','c8d4356c0fec63e8aefbe8f1533a47fee163d897'];
for(const head of heads)execFileSync('git',['merge-base','--is-ancestor',head,sha]);
const results={sha,heads,historical:audit,migrations,steps:[]};
console.log('CANDIDATE '+sha+' HISTORICAL_IDENTICAL '+audit.length+' MIGRATIONS '+migrations.length);
const code=await withSuiteGate(async()=>{
 await waitForQuietWindow();
 async function step(command,args,env=process.env){console.log('STEP '+command+' '+args.join(' '));const start=performance.now();const exit=await runChild(command,args,env);results.steps.push({command,args,exit,duration_ms:Math.round(performance.now()-start)});console.log('RESULT exit='+exit);return exit;}
 for(const [command,args] of [
 ['node_modules/.bin/prisma',['generate']],
 ['node_modules/.bin/eslint',['.','--max-warnings','0']],
 ['node_modules/.bin/tsc',['--noEmit']],
 ['node_modules/.bin/tsc',['-p','tsconfig.worker.json']],
 ['node_modules/.bin/vitest',['run','--config','vitest.config.ts']],
 ['node_modules/.bin/next',['build','--webpack']],
 ['node',['dist/worker/index.js']],
 ['node',['--test','tests/lifecycle/key-deadline-checkpoint.mjs']],
 ['git',['diff','--check']],
 ]){const exit=await step(command,args,{...process.env,NEXT_TELEMETRY_DISABLED:'1'});if(exit)return exit;}
 return withDisposablePostgres({...process.env,TEST_DATABASE_URL:undefined,CARDALOG_DISPOSABLE_DB:'1'},url=>step('node_modules/.bin/vitest',['run','--config','vitest.suites.config.ts'],{...process.env,TEST_DATABASE_URL:url,CARDALOG_TEST_SUITE:'db',CARDALOG_DISPOSABLE_DB:'1'}));
});
results.exit=code;
writeFileSync('docs/b8/evidence/integration-r3-gates.json',JSON.stringify(results,null,2)+'\n');
process.exit(code);
