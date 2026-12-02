import pg from 'pg';
import { demoPartitions } from './demo.js';
import { runDemoPartition } from './demo-scheduler.js';
import { TcgcsvClient } from './ingestion/tcgcsv-adapter.js';
import { TcgcsvScheduler } from './ingestion/tcgcsv-scheduler.js';

// Run with node --conditions=react-server --import tsx src/worker/index.ts.
// The same application image contains the real generated client/source graph.
// No HTTP listener or owner credentials. The private provider scheduler reads
// administrator-approved DB records; the fixture mode never calls providers.
const plans=demoPartitions(process.env.POC_DEMO_CATALOGUE);
const pool=new pg.Pool({connectionString:process.env.DATABASE_URL,max:2,connectionTimeoutMillis:5000});
const tcgcsv=new TcgcsvScheduler(pool,new TcgcsvClient(),{onEvent:event=>{
  console.log(event.skipped===undefined ? `${event.code}: ${event.game}` : `${event.code}: ${event.game} (${event.skipped})`);
}});
let stopping=false;
let wake: (()=>void)|undefined;
for(const signal of ['SIGTERM','SIGINT'] as const) process.once(signal,()=>{stopping=true;wake?.();});
const failures=new Map<string,number>();
let idleFailures=0;
console.log('Cardalog worker started; provider use requires database approval; physical cleanup/key expiry/journal jobs UNAVAILABLE');
try {
  while(!stopping) {
    let nextDelay=5000;
    if(plans.length) {
      for(const plan of plans) {
        if(stopping) break;
        // One partition's failed receipt/lease cannot prevent another from
        // committing. Exhaustion is explicit and requires worker restart.
        if((failures.get(plan.partition)??0)>=5) continue;
        try {
          const client=await pool.connect();
          try {
            const result=await runDemoPartition(client,plan);
            if(result==='COMMITTED') console.log(`PoC synthetic catalogue checkpoint committed: ${plan.partition}`);
            failures.delete(plan.partition);
          } finally {client.release();}
        } catch {
          const count=(failures.get(plan.partition)??0)+1;
          failures.set(plan.partition,count);
          console.error(`POC_WORKER_BATCH_FAILED: ${plan.partition}; no success assumed`);
          if(count>=5) console.error(`POC_WORKER_RETRY_EXHAUSTED: ${plan.partition}`);
        }
      }
      if(plans.every(plan=>(failures.get(plan.partition)??0)>=5)) throw new Error('POC_WORKER_RETRY_EXHAUSTED');
    } else {
      try {
        const result=await tcgcsv.tick(()=>stopping);
        idleFailures=0;
        if(result.progressed) nextDelay=500;
      }
      catch {
        console.error('POC_WORKER_BATCH_FAILED: no success assumed');
        if(++idleFailures>=5) throw new Error('POC_WORKER_RETRY_EXHAUSTED');
      }
    }
    if(!stopping) await new Promise<void>(resolve=>{const timer=setTimeout(()=>{wake=undefined;resolve();},nextDelay);wake=()=>{clearTimeout(timer);wake=undefined;resolve();};});
  }
} finally {await pool.end();console.log('PoC worker stopped');}
