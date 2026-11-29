import { randomBytes } from 'node:crypto';
import { open } from 'node:fs/promises';
const demo=process.argv.includes('--demo');
const secrets=Object.fromEntries(['POC_ADMIN_PASSWORD','POC_WEB_PASSWORD','POC_WORKER_PASSWORD','POC_STORAGE_SECRET_KEY','INVENTORY_PREVIEW_KEY','LISTINGS_PREVIEW_KEY'].map(k=>[k,randomBytes(32).toString('hex')]));
const contents={CARDALOG_TRUSTED_ORIGIN:'http://localhost:3000',OBJECT_STORAGE_PUBLIC_ENDPOINT:'http://localhost:9000',POC_DEMO_CATALOGUE:String(demo),POC_STORAGE_ACCESS_KEY:randomBytes(16).toString('hex'),...secrets};
const f=await open('.env','wx',0o600);
try {await f.writeFile(Object.entries(contents).map(([k,v])=>`${k}=${v}`).join('\n')+'\n');} finally {await f.close();}
console.log(`Generated gitignored .env (0600); existing files are never overwritten. Synthetic demo ${demo?'enabled':'disabled'}.`);
