import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {withSuiteGate,waitForQuietWindow} from '../../../scripts/run-suite.mjs';
import {runChild} from '../../../scripts/run-child.mjs';
const baseline=JSON.parse(readFileSync('docs/b8/PREREQUISITES.json','utf8'));
const audit=(value)=>{
 if(Array.isArray(value)) {for(const v of value)audit(v);return;}
 if(value && typeof value==='object') {
  if(value.path?.endsWith('/migration.sql') && value.sha256) {
   const hash=createHash('sha256').update(readFileSync(value.path)).digest('hex');if(hash!==value.sha256)throw new Error('HISTORICAL_MIGRATION_DRIFT '+value.path);
   console.log('BYTE_IDENTICAL '+value.path);
  } else for(const v of Object.values(value))audit(v);
 }
};
audit(baseline);
console.log('CANDIDATE '+execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim());
const code=await withSuiteGate(async()=>{
 await waitForQuietWindow();
 for(const [command,args] of [
  ['node_modules/.bin/prisma',['generate']],
  ['node_modules/.bin/eslint',['.','--max-warnings','0']],
  ['node_modules/.bin/tsc',['--noEmit']],
  ['node_modules/.bin/tsc',['-p','tsconfig.worker.json']],
  ['node_modules/.bin/vitest',['run','--config','vitest.config.ts']],
  ['node_modules/.bin/next',['build','--webpack']],
  ['node',['--test','tests/lifecycle/key-deadline-checkpoint.mjs']],
  ['git',['diff','--check']],
 ]) {
  console.log('STEP '+command+' '+args.join(' '));const code=await runChild(command,args,process.env);console.log('RESULT exit='+code);if(code)return code;
 }
 return 0;
});
process.exit(code);
