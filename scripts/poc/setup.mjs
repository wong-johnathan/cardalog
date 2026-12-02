import { randomBytes } from 'node:crypto';
import { open } from 'node:fs/promises';
import { parseTcgcsvConfig, tcgcsvGames } from '../../ops/poc/tcgcsv-config.mjs';
const args=process.argv.slice(2);
const live=args[0]==='--tcgcsv';
if(live ? args.length!==3 || args[1]!=='--approval-ref' : args.length>1 || args.some(arg=>!['--demo','--demo-four-games'].includes(arg))) {
  throw new Error('Usage: node scripts/poc/setup.mjs [--demo|--demo-four-games|--tcgcsv --approval-ref "documented private-use permission reference"]');
}
const mode=args[0]==='--demo-four-games'?'four-games':args[0]==='--demo'?'true':'false';
const liveConfig={
  TCGCSV_ENABLED_GAMES:live?tcgcsvGames.join(','):'',
  TCGCSV_APPROVAL_REFERENCE:live?args[2]:'',
};
parseTcgcsvConfig({...liveConfig,POC_DEMO_CATALOGUE:mode});
const secrets=Object.fromEntries(['POC_ADMIN_PASSWORD','POC_WEB_PASSWORD','POC_WORKER_PASSWORD','POC_STORAGE_SECRET_KEY','INVENTORY_PREVIEW_KEY','LISTINGS_PREVIEW_KEY'].map(k=>[k,randomBytes(32).toString('hex')]));
const contents={CARDALOG_TRUSTED_ORIGIN:'http://localhost:3000',OBJECT_STORAGE_PUBLIC_ENDPOINT:'http://localhost:9000',POC_DEMO_CATALOGUE:mode,...liveConfig,POC_STORAGE_ACCESS_KEY:randomBytes(16).toString('hex'),...secrets};
const f=await open('.env','wx',0o600);
try {await f.writeFile(Object.entries(contents).map(([k,v])=>`${k}=${v}`).join('\n')+'\n');} finally {await f.close();}
console.log(`Generated gitignored .env (0600); existing files are never overwritten. Synthetic demo ${mode==='false'?'disabled':mode==='four-games'?'enabled for four games':'enabled'}. Approved TCGCSV ingestion ${live?'requested for four games; admin initialization required':'disabled'}.`);
