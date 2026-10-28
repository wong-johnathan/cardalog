import { z } from "zod";
const LeaseSchema = z.strictObject({ job_id: z.uuid(), run_id: z.uuid(), fence: z.string().regex(/^[1-9][0-9]*$/) });
const partitionSchema = z.string().regex(/^SYNTHETIC:v[12]:(MTG|POKEMON|GA|RIFTBOUND|LORCANA)$/);
export function retryDelay(attempt: number, jitter: number): number | null {
  if (!Number.isInteger(attempt) || attempt < 1 || !Number.isFinite(jitter) || jitter < 0 || jitter > 1) throw new Error("VALIDATION");
  if (attempt > 5) return null;
  return Math.min(3600000, Math.floor(1000 * 2 ** (attempt - 1) * (1 + jitter)));
}
export type IngestionLease = z.infer<typeof LeaseSchema>;
export interface IngestionDatabase { query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }> }
// Internal same-repo worker only. No HTTP worker/replay endpoint, no provider
// adapter/fetch fallback and no automatic grants. Caller uses a restricted login.
export class FixtureIngestionWorker {
  constructor(private readonly db: IngestionDatabase) {}
  async claim(partition: string) {
    const key = partitionSchema.parse(partition);
    const result = await this.db.query("SELECT job_id,run_id,fence::text FROM claim_job_v1('ingestion',$1,60)", [key]);
    return LeaseSchema.parse(result.rows[0]);
  }
  async renew(rawProof: unknown, partition: string) {
    const proof = LeaseSchema.parse(rawProof);
    const result = await this.db.query("SELECT job_id,run_id,fence::text FROM renew_job_v1('ingestion',$1,$2::uuid,$3::bigint,60)", [partitionSchema.parse(partition), proof.run_id, proof.fence]);
    const renewed = LeaseSchema.parse(result.rows[0]); if (renewed.job_id !== proof.job_id) throw new Error("FORBIDDEN"); return renewed;
  }
  async apply(rawProof: unknown, rawPage: unknown) {
    const proof = LeaseSchema.parse(rawProof);
    // SQL function computes plans, applies rows, seals, receipts and checkpoint
    // within ONE statement/transaction. Lost-ACK retry uses the identical page.
    // The SQL closed schema is authoritative even for direct worker callers;
    // web/demo callers also stage through FixturePageSchema in the adapter.
    const result = await this.db.query("SELECT ingest_page_v1($1::uuid,$2::uuid,$3::bigint,$4::jsonb) result", [proof.job_id, proof.run_id, proof.fence, JSON.stringify(rawPage)]);
    return result.rows[0]?.result;
  }
  async replay(rawProof: unknown, rawPage: unknown, quarantineIds: readonly string[]) {
    // SQL additionally requires an operator-provisioned IngestReplay.v1 command,
    // matching source/game quarantines, current checkpoint and <=100 rows.
    const page = z.record(z.string(), z.unknown()).parse(rawPage);
    return this.apply(rawProof, { ...page, replay_ids: z.array(z.uuid()).min(1).max(100).parse(quarantineIds) });
  }
  async recordFailure(rawProof: unknown, attemptId: string, attempt: number, jitter: number) {
    const proof = LeaseSchema.parse(rawProof);
    const retry_after_ms = retryDelay(attempt, jitter);
    if (retry_after_ms === null) return { state: "RETRY_EXHAUSTED" as const, retry_after_ms: null };
    z.string().min(1).max(80).parse(attemptId);
    await this.db.query("SELECT record_ingestion_failure_v1($1::uuid,$2::uuid,$3::bigint,'TRANSPORT',$4)", [proof.job_id, proof.run_id, proof.fence, attemptId]);
    return { state: "RETRY_SCHEDULED" as const, retry_after_ms };
  }
}
