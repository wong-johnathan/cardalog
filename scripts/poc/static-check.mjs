import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp,readFile,rm,stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { mkdir } from 'node:fs/promises';
import { composeInvocation } from './compose-command.mjs';
await mkdir('.verification',{recursive:true});
const dir=await mkdtemp(resolve('.verification/poc-config-'));
try {
 const setup=spawnSync(process.execPath,[resolve('scripts/poc/setup.mjs'),'--demo'],{cwd:dir,encoding:'utf8'});
 assert.equal(setup.status,0);assert.ok(setup.stdout.includes('Synthetic demo enabled'));
 const file=resolve(dir,'.env'),text=await readFile(file,'utf8');
 assert.equal((await stat(file)).mode&0o777,0o600);
 const values=Object.fromEntries(text.trim().split('\n').map(line=>{const i=line.indexOf('=');return [line.slice(0,i),line.slice(i+1)];}));
 const secretNames=['POC_ADMIN_PASSWORD','POC_WEB_PASSWORD','POC_WORKER_PASSWORD','POC_STORAGE_SECRET_KEY','INVENTORY_PREVIEW_KEY','LISTINGS_PREVIEW_KEY'];
 for(const name of secretNames) {assert.match(values[name],/^[0-9a-f]{64}$/);assert.ok(!setup.stdout.includes(values[name]));}
 assert.equal(new Set(secretNames.map(n=>values[n])).size,secretNames.length);
 assert.notEqual(spawnSync(process.execPath,[resolve('scripts/poc/setup.mjs')],{cwd:dir,encoding:'utf8'}).status,0);
 assert.equal(await readFile(file,'utf8'),text,'rerun overwrote stable credentials');
 const {binary,prefix}=composeInvocation(process.env.POC_COMPOSE_BIN);
 const config=spawnSync(binary,[...prefix,'-f',resolve('docker-compose.yml'),'--env-file',file,'config','--format','json'],{encoding:'utf8'});
 assert.equal(config.status,0,'Compose rendering failed (no Docker runtime claimed)');
 const stack=JSON.parse(config.stdout),s=stack.services;
 assert.deepEqual(Object.keys(s).sort(),['db','init','mailpit','storage','storage-init','web','worker']);
 assert.ok(!s.db.ports);assert.ok(!s.worker.ports);
 for(const service of Object.values(s)) {
   assert.ok(!service.privileged&&!service.tmpfs&&service.network_mode!=='host');
   for(const p of service.ports??[]) assert.equal(p.host_ip,'127.0.0.1');
   for(const v of service.volumes??[]) assert.ok(!String(v.source).includes('docker.sock'));
 }
 for(const name of ['db','storage','mailpit']) assert.ok(s[name].image.includes('@sha256:'));
 assert.equal(s.web.environment.AUTH_GOOGLE_ENABLED,'false');assert.equal(s.web.environment.AUTH_PASSWORD_ENABLED,'true');
 for(const service of ['init','web','worker']) assert.equal(s[service].environment.POC_DEMO_CATALOGUE,'true');
 assert.ok(s.web.environment.DATABASE_URL.includes('cardalog_poc_web'));
 assert.ok(!JSON.stringify(s.web).includes(values.POC_ADMIN_PASSWORD));
 assert.ok(!JSON.stringify(s.worker).includes(values.POC_ADMIN_PASSWORD));
 assert.equal(s.web.depends_on.init.condition,'service_completed_successfully');
 assert.equal(s.web.depends_on['storage-init'].condition,'service_completed_successfully');
 assert.ok(s.db.volumes.some(v=>v.type==='volume'));assert.ok(s.storage.volumes.some(v=>v.type==='volume'));
 console.log('PASS setup randomness/secrecy/0600/non-overwrite and canonical Compose render: restricted identities, private loopback services, durable named volumes, init dependencies, pinned images (NOT runtime)');
} finally {await rm(dir,{recursive:true,force:true});}
