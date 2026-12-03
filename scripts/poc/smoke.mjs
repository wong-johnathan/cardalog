import { spawnSync } from 'node:child_process';
import { mkdir,readFile,writeFile } from 'node:fs/promises';
import { journey } from './journey.mjs';
import { composeFileArgs } from './compose-command.mjs';

const project=process.env.COMPOSE_PROJECT_NAME;
if(process.env.POC_SMOKE_DISPOSABLE!=='1'||!/^cardalog-poc-smoke-[a-z0-9-]+$/.test(project??'')) throw new Error('UNIQUE_DISPOSABLE_SMOKE_PROJECT_REQUIRED');
const bin=process.env.POC_COMPOSE_BIN??'docker';
const prefix=bin==='docker'?['compose']:[];
// Always build the exact checkout, never a previously published image.
const buildFiles=composeFileArgs('build');
const args=[...prefix,...buildFiles,'--project-name',project];
const envFile=(await readFile('.env','utf8')).split('\n');
const demoMode=process.env.POC_DEMO_CATALOGUE??envFile.find(line=>line.startsWith('POC_DEMO_CATALOGUE='))?.split('=')[1];
if(!['true','four-games'].includes(demoMode)) throw new Error('EXPLICIT_SYNTHETIC_SMOKE_MODE_REQUIRED');
const secrets=envFile.filter(l=>/^(POC_.*(?:PASSWORD|KEY)|.*PREVIEW_KEY)=/.test(l)).map(l=>l.slice(l.indexOf('=')+1)).filter(Boolean);
function sanitize(text) {
  for(const secret of secrets) text=text.replaceAll(secret,'[REDACTED]');
  return text.replace(/postgres(?:ql)?:\/\/[^\s]+/g,'[REDACTED_DB_URL]').replace(/X-Amz-Signature=[0-9a-f]+/gi,'X-Amz-Signature=[REDACTED]');
}
const records=[];
function compose(...more) {
  const start=new Date().toISOString();
  const result=spawnSync(bin,[...args,...more],{encoding:'utf8',timeout:15*60*1000,maxBuffer:16*1024*1024});
  records.push({command:more,start,end:new Date().toISOString(),status:result.status,output:sanitize((result.stdout??'')+(result.stderr??''))});
  if(result.error||result.status!==0) throw new Error(`Compose ${more[0]} failed: ${sanitize((result.stderr??'').slice(-3000))}`);
  return result.stdout.trim();
}
const up=()=>compose('up','--build','-d','--wait','--wait-timeout','240');
await mkdir('.verification/poc',{recursive:true});
let failure;
try {
  up();
  await journey({
    demoMode,
    query:async sql=>compose('exec','-T','db','psql','-U','cardalog_poc_admin','-d','cardalog_poc','-Atq','-c',sql),
    checkDeleted:async key=>{compose('exec','-T','web','node','--conditions=react-server','--import','tsx','ops/poc/check-staging.ts',key);},
    restart:async mode=>{
      if(mode==='recreate') compose('up','-d','--no-deps','--no-build','--pull','never','--force-recreate','--wait','web','worker');
      else {compose('down','--timeout','20');up();}
    },
  });
  console.log('PASS actual Compose/browser/SMTP/DB/private storage/restart smoke');
} catch(error) {failure=error;}
finally {
  try {compose('ps','--all');compose('logs','--no-color','--tail','200');} catch { /* original failure retained */ }
  try {compose('down','--volumes','--remove-orphans','--timeout','20');} catch(error) {failure??=error;}
  await writeFile('.verification/poc/compose-execution.json',JSON.stringify({project,sha:process.env.GITHUB_SHA??null,composeFiles:buildFiles,records},null,2)+'\n');
}
if(failure) throw failure;
