import pg from 'pg';
import { FixtureIngestionWorker } from './ingestion/worker.js';
import { demoPage } from './demo.js';

// Run with node --conditions=react-server --import tsx src/worker/index.ts.
// The same application image contains the real generated client/source graph.
// No HTTP listener, owner credentials, external-provider or deletion adapter.
const pool=new pg.Pool({connectionString:process.env.DATABASE_URL,max:2,connectionTimeoutMillis:5000});
let stopping=false;
let wake: (()=>void)|undefined;
for(const signal of ['SIGTERM','SIGINT'] as const) process.once(signal,()=>{stopping=true;wake?.();});
let failures=0;
console.log('PoC worker started; physical cleanup/key expiry/journal/provider jobs UNAVAILABLE');
try {
  while(!stopping) {
    try {
      if(process.env.POC_DEMO_CATALOGUE==='true') {
        const client=await pool.connect();
        try {
          const worker=new FixtureIngestionWorker(client);
          const row=(await client.query(`SELECT id,status,cursor,lease_until<=clock_timestamp() expired FROM "WorkerJob" WHERE kind='ingestion' AND source='SYNTHETIC:v1:MTG' ORDER BY started_at DESC LIMIT 1`)).rows[0];
          if(!row || (row.status==='RUNNING' && row.expired && row.cursor!==demoPage.cursor)) {
            const lease = row ? (await client.query(`SELECT job_id,run_id,fence::text FROM takeover_job_v1('ingestion','SYNTHETIC:v1:MTG',60)`)).rows[0] : await worker.claim('SYNTHETIC:v1:MTG');
            await worker.apply(lease,demoPage);
            console.log('PoC synthetic catalogue checkpoint committed');
          }
        } finally {client.release();}
      } else {
        await pool.query('SELECT 1');
      }
      failures=0;
    } catch {
      console.error('POC_WORKER_BATCH_FAILED: no success assumed');
      if(++failures>=5) throw new Error('POC_WORKER_RETRY_EXHAUSTED');
    }
    if(!stopping) await new Promise<void>(resolve=>{const timer=setTimeout(()=>{wake=undefined;resolve();},5000);wake=()=>{clearTimeout(timer);wake=undefined;resolve();};});
  }
} finally {await pool.end();console.log('PoC worker stopped');}
