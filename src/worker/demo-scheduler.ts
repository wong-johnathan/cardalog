import type { DemoPartition } from './demo';
import { FixtureIngestionWorker, type IngestionDatabase } from './ingestion/worker';

type RunResult = 'COMMITTED' | 'NO_CONTINUATION' | 'WAITING';

// A bounded static demonstrator, not a production ingestion scheduler. Each
// game has a separate persisted checkpoint, capability, lease and fencing token.
// Restart derives the next page from that checkpoint; it never rewinds it.
export async function runDemoPartition(db: IngestionDatabase, plan: DemoPartition): Promise<RunResult> {
  const row=(await db.query(`
    SELECT id,status,cursor,lease_until<=clock_timestamp() expired
    FROM "WorkerJob" WHERE kind='ingestion' AND source=$1
    ORDER BY started_at DESC LIMIT 1`, [plan.partition])).rows[0];
  const cursor=row?.cursor ?? null;
  const next=plan.pages.findIndex(page => page.previous_cursor===cursor);
  if(next<0) return 'NO_CONTINUATION'; // No authored continuation from a later/foreign checkpoint; never overwrite it.
  if(row && (row.status!=='RUNNING' || row.expired!==true)) return 'WAITING';
  const worker=new FixtureIngestionWorker(db);
  const lease=row
    ? (await db.query("SELECT job_id,run_id,fence::text FROM takeover_job_v1('ingestion',$1,60)",[plan.partition])).rows[0]
    : await worker.claim(plan.partition);
  for(const page of plan.pages.slice(next)) {
    // Claim and then advance using the existing guarded SQL compare-and-swap;
    // each small page is atomic and an expired or replaced fence fails closed.
    await worker.apply(lease,page);
  }
  return 'COMMITTED';
}
