import "server-only";

// External authority MUST be non-rewindable relative to DB/backup restore. This
// interface specifies an obligation, not a working KMS/HSM implementation.
// No key bytes enter the application, DB, dump, journal or local filesystem.
export type DeadlineRequest = Readonly<{ subject_id: string; purge_at: string; idempotency_key: string }>;
export type DeadlineAttestation = Readonly<{
  authority: string; subject_id: string; key_ref: string; purge_at: string;
  status: "SCHEDULED_IRREVERSIBLE" | "DESTROYED"; observed_at: string;
  nonce: string; signed_attestation: string;
}>;
export interface SubjectKeyDeadlineBackend {
  readonly evidence: "UNAVAILABLE" | "NON_SECURITY_TEST_DOUBLE" | "EXTERNAL_VERIFIED";
  // Same subject/key with a different deadline must fail; never extend on retry.
  schedule(request: DeadlineRequest): Promise<DeadlineAttestation>;
  // Challenge-bound live state, not a cached/snapshot-restorable assertion.
  current(subjectId: string, nonce: string): Promise<DeadlineAttestation>;
  verify(attestation: DeadlineAttestation, nonce: string): Promise<boolean>;
  readiness(): Promise<boolean>;
}
const unavailable = async (): Promise<never> => { throw new Error("SUBJECT_KEY_DEADLINE_UNAVAILABLE"); };
export const unavailableSubjectKeyDeadlineBackend: SubjectKeyDeadlineBackend = Object.freeze({
  evidence: "UNAVAILABLE", schedule: unavailable, current: unavailable, verify: unavailable, readiness: unavailable,
});
// There is deliberately no environment switch/provider registry/local adapter.
// A test double cannot turn the release/restore/finalization boundary green.
export async function requireDeadlineAuthority(backend: SubjectKeyDeadlineBackend = unavailableSubjectKeyDeadlineBackend): Promise<void> {
  if (backend.evidence !== "EXTERNAL_VERIFIED" || !(await backend.readiness())) throw new Error("SUBJECT_KEY_DEADLINE_UNAVAILABLE");
}
