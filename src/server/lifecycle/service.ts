import "server-only";

// The repository boundary is intentionally transactional: implementations must
// recheck the checkpoint, current subject lease, pending parties and cleanup
// under the installed closed SQL admission. A prior read is NOT write authority.
// Timestamp strings are PostgreSQL microseconds, never JS Date roundtrips.
export type DeletionCheckpoint = Readonly<{
  subject_id: string;
  phase: "REQUESTED" | "ACCESS_DISABLED" | "PROJECTING" | "RECONCILING" | "DELETED_COMPLETE" | "PURGED";
  cursor: string | null;
  checkpoint_version: string;
  run_id: string;
  fence: string;
  failure_status: "QUARANTINED" | "RETRY_EXHAUSTED" | null;
  effective_deleted_at: string | null;
  purge_at: string | null;
  finalization_event_id: string | null;
}>;
export type Reconciliation = Readonly<{ reconciliation_digest: string; key_refs: readonly string[] }>;
export type FinalizationProposal = Reconciliation & Readonly<{
  subject_id: string; event_id: string; effective_deleted_at: string; purge_at: string;
}>;
export type FinalizationRecovery = Readonly<{
  outcome: "COMMITTED" | "ROLLED_BACK" | "UNKNOWN";
  checkpoint: DeletionCheckpoint | null;
}>;
export interface DeletionRepository {
  read(subjectId: string): Promise<DeletionCheckpoint>;
  // Atomic access disable/revoke only. Never starts the retention clock.
  disable(expected: DeletionCheckpoint): Promise<DeletionCheckpoint>;
  // Aggregate+dependent-row limits, data and cursor commit in the SAME tx.
  project(expected: DeletionCheckpoint, maxAggregates: number): Promise<DeletionCheckpoint>;
  reconcile(expected: DeletionCheckpoint): Promise<Reconciliation>;
  // Under User/fence/CAS locks, reconcile again, capture clock_timestamp() and
  // exact six-UTC-calendar-month deadline, then invoke prepare before COMMIT.
  // DB must atomically commit immutable times/event, envelopes and delivery row.
  finalize(expected: DeletionCheckpoint, prepare: (proposal: FinalizationProposal) => Promise<void>): Promise<DeletionCheckpoint>;
  // Fresh primary connection; no retry, scheduling or deadline mutation here.
  recoverFinalization(subjectId: string, eventId: string): Promise<FinalizationRecovery>;
  // CAS/fenced failure status, not a phase transition or deadline rewrite.
  quarantine(expected: DeletionCheckpoint, safeCode: "FINALIZATION_RECONCILIATION_REQUIRED", proposal: FinalizationProposal): Promise<void>;
}
export interface DeletionFinalizationAuthority {
  // Trusted injected boundary, NOT caller JSON. Must verify envelopes, prepare
  // irrevocable exact-deadline authority plus external journal, and obtain fresh
  // authenticated current state. A delivery ledger inside DB is not a journal.
  prepare(proposal: FinalizationProposal): Promise<void>;
}
const unavailableAuthority: DeletionFinalizationAuthority = Object.freeze({
  async prepare(): Promise<never> { throw new Error("DELETION_FINALIZATION_UNAVAILABLE"); },
});
function matchesCheckpoint(a: DeletionCheckpoint, b: DeletionCheckpoint) {
  return a.subject_id === b.subject_id && a.run_id === b.run_id && a.fence === b.fence &&
    a.checkpoint_version === b.checkpoint_version && a.phase === b.phase && a.cursor === b.cursor;
}
function sameInventory(a: readonly string[], b: readonly string[]) {
  const sortedB = [...b].sort();
  return a.length === b.length && new Set(a).size === a.length && new Set(b).size === b.length &&
    [...a].sort().every((key, index) => key === sortedB[index]);
}
function committedMatches(row: DeletionCheckpoint | null, proposal: FinalizationProposal): row is DeletionCheckpoint {
  return row !== null && ["DELETED_COMPLETE", "PURGED"].includes(row.phase) &&
    row.subject_id === proposal.subject_id && row.finalization_event_id === proposal.event_id &&
    row.effective_deleted_at === proposal.effective_deleted_at && row.purge_at === proposal.purge_at;
}

export class DeletionService {
  constructor(private readonly repository: DeletionRepository,
    private readonly authority: DeletionFinalizationAuthority = unavailableAuthority) {}

  // One bounded step, never a catch-and-loop worker. The caller must acquire or
  // renew the existing subject lease and submit the last committed checkpoint.
  async step(expected: DeletionCheckpoint, maxAggregates = 100): Promise<DeletionCheckpoint> {
    if (!Number.isInteger(maxAggregates) || maxAggregates < 1 || maxAggregates > 100) throw new Error("INVALID_BATCH_LIMIT");
    const current = await this.repository.read(expected.subject_id);
    if (current.failure_status !== null) throw new Error("DELETION_QUARANTINED");
    if (!matchesCheckpoint(current, expected)) throw new Error("STALE_DELETION_CHECKPOINT");
    if (current.phase === "DELETED_COMPLETE" || current.phase === "PURGED") return current;
    if (current.phase === "REQUESTED") return this.repository.disable(current);
    if (current.phase === "ACCESS_DISABLED" || current.phase === "PROJECTING") return this.repository.project(current, maxAggregates);
    if (current.phase !== "RECONCILING") throw new Error("INVALID_DELETION_PHASE");
    if (this.authority === unavailableAuthority) throw new Error("DELETION_FINALIZATION_UNAVAILABLE");
    const reconciled = await this.repository.reconcile(current);
    let proposed: FinalizationProposal | null = null;
    try {
      const result = await this.repository.finalize(current, async proposal => {
        if (proposed !== null || proposal.subject_id !== current.subject_id ||
          proposal.reconciliation_digest !== reconciled.reconciliation_digest ||
          !sameInventory(proposal.key_refs, reconciled.key_refs)) throw new Error("RECONCILIATION_CHANGED");
        // Set BEFORE contacting authority: a rejected promise may have scheduled
        // successfully and lost its ACK. It is not safe to infer rollback there.
        proposed = Object.freeze({ ...proposal, key_refs: Object.freeze([...proposal.key_refs]) });
        await this.authority.prepare(proposed);
      });
      if (proposed === null || !committedMatches(result, proposed)) throw new Error("FINALIZATION_RESULT_MISMATCH");
      return result;
    } catch (error) {
      if (proposed === null) throw error; // No external scheduling was attempted.
      const proposal: FinalizationProposal = proposed;
      let recovered: FinalizationRecovery;
      try { recovered = await this.repository.recoverFinalization(current.subject_id, proposal.event_id); }
      catch { recovered = { outcome: "UNKNOWN", checkpoint: null }; }
      if (recovered.outcome === "COMMITTED" && committedMatches(recovered.checkpoint, proposal)) return recovered.checkpoint;
      // Even proven DB rollback is unsafe after a possibly successful external
      // prepare. Preserve the proposal for external reconciliation; never restamp.
      await this.repository.quarantine(current, "FINALIZATION_RECONCILIATION_REQUIRED", proposal);
      // Do not retain an external error/cause: transports may include payloads,
      // contact fields or credentials. Durable state receives only the code and
      // opaque event/deadline proposal, never the original failure text.
      throw new Error("FINALIZATION_RECONCILIATION_REQUIRED");
    }
  }
}
