import { describe, expect, test, vi } from "vitest";
vi.mock("server-only", () => ({}));
import {
  DeletionService, type DeletionCheckpoint, type DeletionRepository,
  type FinalizationProposal, type DeletionFinalizationAuthority,
} from "../../src/server/lifecycle/service";

// NON-SECURITY orchestration doubles. No ciphertext, destruction or PostgreSQL
// guard proof is asserted by this suite. Runtime SQL verification is separate.
const checkpoint = (phase: DeletionCheckpoint["phase"] = "REQUESTED"): DeletionCheckpoint => ({
  subject_id: "subject", phase, cursor: null, checkpoint_version: "0", run_id: "run", fence: "1",
  failure_status: null, effective_deleted_at: null, purge_at: null, finalization_event_id: null,
});
const proposal: FinalizationProposal = {
  subject_id: "subject", event_id: "event", effective_deleted_at: "2026-08-31T12:34:56.123456Z",
  purge_at: "2027-02-28T12:34:56.123456Z", key_refs: ["key"], reconciliation_digest: "digest",
};
function fixture(phase: DeletionCheckpoint["phase"] = "REQUESTED") {
  let row = checkpoint(phase);
  const calls: string[] = [];
  let committed: DeletionCheckpoint | null = null;
  const repo: DeletionRepository = {
    read: vi.fn(async () => committed ?? row),
    disable: vi.fn(async () => { calls.push("disable"); row = { ...row, phase: "ACCESS_DISABLED", checkpoint_version: "1" }; return row; }),
    project: vi.fn(async (_expected, limit) => { calls.push(`project:${limit}`); row = { ...row, phase: "RECONCILING", checkpoint_version: "2" }; return row; }),
    reconcile: vi.fn(async () => { calls.push("reconcile"); return { ...proposal }; }),
    finalize: vi.fn(async (_expected, prepare) => {
      calls.push("finalize-begin"); await prepare(proposal); calls.push("finalize-commit");
      row = { ...row, phase: "DELETED_COMPLETE", effective_deleted_at: proposal.effective_deleted_at,
        purge_at: proposal.purge_at, finalization_event_id: proposal.event_id };
      committed = row; return row;
    }),
    recoverFinalization: vi.fn(async () => ({ outcome: committed ? "COMMITTED" : "UNKNOWN", checkpoint: committed } as const)),
    quarantine: vi.fn(async (_expected, code) => { calls.push(`quarantine:${code}`); }),
  };
  const authority: DeletionFinalizationAuthority = {
    prepare: vi.fn(async () => { calls.push("authority"); }),
  };
  const service = new DeletionService(repo, authority);
  return { repo, service, authority, calls, get row() { return row; } };
}

describe("B8 deletion bounded orchestration (NON-SECURITY doubles)", () => {
  test("disable commits before projection; reconciliation precedes finalization", async () => {
    const f = fixture();
    await f.service.step(f.row);
    expect(f.calls).toEqual(["disable"]);
    await f.service.step(f.row);
    expect(f.calls).toEqual(["disable", "project:100"]);
    await f.service.step(f.row);
    expect(f.calls).toEqual(["disable", "project:100", "reconcile", "finalize-begin", "authority", "finalize-commit"]);
    expect(f.row.effective_deleted_at).toBe(proposal.effective_deleted_at);
    expect(f.row.purge_at).toBe(proposal.purge_at);
  });
  test.each([0, -1, 101, 1.5, NaN, Infinity])("rejects unbounded batch %s before any repository call", async limit => {
    const f = fixture("PROJECTING");
    await expect(f.service.step(f.row, limit)).rejects.toThrow("INVALID_BATCH_LIMIT");
    expect(f.repo.read).not.toHaveBeenCalled();
    expect(f.repo.project).not.toHaveBeenCalled();
  });
  test.each(["PENDING_BUYER", "PENDING_SELLER", "CLEANUP_PENDING"])("%s leaves the request untouched", async code => {
    const f = fixture();
    vi.mocked(f.repo.disable).mockRejectedValue(new Error(code));
    await expect(f.service.step(f.row)).rejects.toThrow(code);
    expect(f.repo.project).not.toHaveBeenCalled();
    expect(f.repo.quarantine).not.toHaveBeenCalled();
    expect(f.row.effective_deleted_at).toBeNull();
  });
  test.each(["run_id", "fence", "checkpoint_version", "phase", "cursor"] as const)("rejects stale %s without a write", async field => {
    const f = fixture("PROJECTING");
    const expected = { ...f.row, [field]: "stale" } as DeletionCheckpoint;
    await expect(f.service.step(expected)).rejects.toThrow("STALE_DELETION_CHECKPOINT");
    expect(f.repo.project).not.toHaveBeenCalled();
  });
  test("default finalization authority fails closed before finalize is called", async () => {
    const f = fixture("RECONCILING");
    const service = new DeletionService(f.repo);
    await expect(service.step(f.row)).rejects.toThrow("DELETION_FINALIZATION_UNAVAILABLE");
    expect(f.repo.finalize).not.toHaveBeenCalled();
    expect(f.row.phase).toBe("RECONCILING");
    expect(f.row.purge_at).toBeNull();
  });
  test("failed reconciliation never opens finalization or schedules authority", async () => {
    const f = fixture("RECONCILING");
    vi.mocked(f.repo.reconcile).mockRejectedValue(new Error("RECONCILIATION_FAILED"));
    await expect(f.service.step(f.row)).rejects.toThrow("RECONCILIATION_FAILED");
    expect(f.repo.finalize).not.toHaveBeenCalled();
    expect(f.authority.prepare).not.toHaveBeenCalled();
  });
  test("changed locked proposal is denied without scheduling", async () => {
    const f = fixture("RECONCILING");
    vi.mocked(f.repo.finalize).mockImplementation(async (_expected, prepare) => {
      await prepare({ ...proposal, reconciliation_digest: "changed" }); return f.row;
    });
    await expect(f.service.step(f.row)).rejects.toThrow("RECONCILIATION_CHANGED");
    expect(f.authority.prepare).not.toHaveBeenCalled();
  });
  test("lost finalization acknowledgement recovers exact committed microseconds without rescheduling", async () => {
    const f = fixture("RECONCILING");
    const finalize = vi.mocked(f.repo.finalize).getMockImplementation()!;
    vi.mocked(f.repo.finalize).mockImplementationOnce(async (expected, prepare) => {
      await finalize(expected, prepare); throw new Error("connection lost");
    });
    const result = await f.service.step(f.row);
    expect(result.phase).toBe("DELETED_COMPLETE");
    expect(result.purge_at).toBe(proposal.purge_at);
    expect(f.authority.prepare).toHaveBeenCalledTimes(1);
    await f.service.step(result);
    expect(f.authority.prepare).toHaveBeenCalledTimes(1);
    expect(f.repo.finalize).toHaveBeenCalledTimes(1);
  });
  test.each(["UNKNOWN", "ROLLED_BACK"] as const)("scheduled authority plus %s commit cannot restamp or retry", async outcome => {
    const f = fixture("RECONCILING");
    vi.mocked(f.repo.finalize).mockImplementation(async (_expected, prepare) => {
      await prepare(proposal); throw new Error("connection lost");
    });
    vi.mocked(f.repo.recoverFinalization).mockResolvedValue({ outcome, checkpoint: null });
    await expect(f.service.step(f.row)).rejects.toThrow("FINALIZATION_RECONCILIATION_REQUIRED");
    expect(f.repo.quarantine).toHaveBeenCalledWith(f.row, "FINALIZATION_RECONCILIATION_REQUIRED", proposal);
    expect(f.repo.finalize).toHaveBeenCalledTimes(1);
    expect(f.authority.prepare).toHaveBeenCalledTimes(1);
  });
  test("authority failure can have external side effects and therefore also requires recovery", async () => {
    const f = fixture("RECONCILING");
    vi.mocked(f.authority.prepare).mockRejectedValue(new Error("transport lost after scheduling"));
    await expect(f.service.step(f.row)).rejects.toThrow("FINALIZATION_RECONCILIATION_REQUIRED");
    expect(f.repo.recoverFinalization).toHaveBeenCalledTimes(1);
    expect(f.repo.quarantine).toHaveBeenCalledTimes(1);
    expect(f.row.phase).toBe("RECONCILING");
  });
  test("quarantined checkpoints cannot project", async () => {
    const f = fixture("PROJECTING");
    vi.mocked(f.repo.read).mockResolvedValue({ ...f.row, failure_status: "QUARANTINED" });
    await expect(f.service.step(f.row)).rejects.toThrow("DELETION_QUARANTINED");
    expect(f.repo.project).not.toHaveBeenCalled();
  });
  test("failure to reach primary recovery quarantines the exact proposal", async () => {
    const f = fixture("RECONCILING");
    vi.mocked(f.repo.finalize).mockImplementation(async (_expected, prepare) => {
      await prepare(proposal); throw new Error("connection lost");
    });
    vi.mocked(f.repo.recoverFinalization).mockRejectedValue(new Error("primary unavailable"));
    await expect(f.service.step(f.row)).rejects.toThrow("FINALIZATION_RECONCILIATION_REQUIRED");
    expect(f.repo.quarantine).toHaveBeenCalledWith(f.row, "FINALIZATION_RECONCILIATION_REQUIRED", proposal);
  });
  test.each(["purge_at", "effective_deleted_at", "finalization_event_id", "subject_id"] as const)("recovered mismatched %s is not an acknowledgement", async field => {
    const f = fixture("RECONCILING");
    vi.mocked(f.repo.finalize).mockImplementation(async (_expected, prepare) => {
      await prepare(proposal); throw new Error("connection lost");
    });
    vi.mocked(f.repo.recoverFinalization).mockResolvedValue({ outcome: "COMMITTED", checkpoint: {
      ...f.row, phase: "DELETED_COMPLETE", effective_deleted_at: proposal.effective_deleted_at,
      purge_at: proposal.purge_at, finalization_event_id: proposal.event_id, [field]: "mismatch",
    } });
    await expect(f.service.step(f.row)).rejects.toThrow("FINALIZATION_RECONCILIATION_REQUIRED");
    expect(f.repo.quarantine).toHaveBeenCalledTimes(1);
  });
  test("one transaction cannot schedule a second proposed event", async () => {
    const f = fixture("RECONCILING");
    vi.mocked(f.repo.finalize).mockImplementation(async (_expected, prepare) => {
      await prepare(proposal); await prepare({ ...proposal, event_id: "second" }); return f.row;
    });
    await expect(f.service.step(f.row)).rejects.toThrow("FINALIZATION_RECONCILIATION_REQUIRED");
    expect(f.authority.prepare).toHaveBeenCalledTimes(1);
    expect(f.repo.recoverFinalization).toHaveBeenCalledWith("subject", "event");
  });
  test("a mismatched return cannot silently accept a restamped deadline", async () => {
    const f = fixture("RECONCILING");
    vi.mocked(f.repo.finalize).mockImplementation(async (_expected, prepare) => {
      await prepare(proposal);
      return { ...f.row, phase: "DELETED_COMPLETE", effective_deleted_at: proposal.effective_deleted_at,
        purge_at: "2027-03-01T00:00:00.000000Z", finalization_event_id: proposal.event_id };
    });
    await expect(f.service.step(f.row)).rejects.toThrow("FINALIZATION_RECONCILIATION_REQUIRED");
    expect(f.repo.quarantine).toHaveBeenCalledWith(f.row, "FINALIZATION_RECONCILIATION_REQUIRED", proposal);
  });
});
