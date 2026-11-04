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
  if (backend.evidence !== "EXTERNAL_VERIFIED" || (await backend.readiness()) !== true) throw new Error("SUBJECT_KEY_DEADLINE_UNAVAILABLE");
}

export type AuthorityOptions = Readonly<{ now?: () => string; allowNonSecurity?: boolean }>;
export type AuthorityDependency = Pick<SubjectKeyDeadlineBackend, 'evidence' | 'readiness'>;
export const authorityNow = (options: AuthorityOptions): string => options.now?.() ?? new Date().toISOString();
// PostgreSQL timestamps remain exact strings. Never compare truncated JS dates.
export function deadlineMicros(value: string): bigint {
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?Z$/.exec(value);
  if (!match) throw new Error('INVALID_AUTHORITY_TIME');
  const base = match[1] + '.000Z';
  const millis = Date.parse(base);
  if (!Number.isFinite(millis) || new Date(millis).toISOString() !== base) throw new Error('INVALID_AUTHORITY_TIME');
  return BigInt(millis) * 1000n + BigInt((match[2] ?? '').padEnd(6, '0'));
}
export async function requireAuthorityDependency(backend: AuthorityDependency, options: AuthorityOptions = {}): Promise<void> {
  if (!(backend.evidence === 'EXTERNAL_VERIFIED' || (options.allowNonSecurity === true && backend.evidence === 'NON_SECURITY_TEST_DOUBLE')) || (await backend.readiness()) !== true) throw new Error('RETENTION_AUTHORITY_UNAVAILABLE');
}
// Production acceptance must supply ALL three independently verified resources.
// No test option is accepted by this boundary.
export async function requireRetentionLaunch(
  key: SubjectKeyDeadlineBackend = unavailableSubjectKeyDeadlineBackend,
  envelope: AuthorityDependency = unavailableSubjectKeyDeadlineBackend,
  journal: AuthorityDependency = unavailableSubjectKeyDeadlineBackend,
): Promise<void> {
  await requireDeadlineAuthority(key);
  await requireAuthorityDependency(envelope);
  await requireAuthorityDependency(journal);
}
export async function requireCurrentDeadline(
  backend: SubjectKeyDeadlineBackend,
  expected: Readonly<{subject_id:string;key_ref:string;purge_at:string}>,
  options: AuthorityOptions = {},
  allowDestroyed = false,
  onClockObservation?: (now: bigint) => void,
): Promise<DeadlineAttestation> {
  await requireAuthorityDependency(backend, options);
  // A fixture clock is never authority for an externally labelled dependency.
  if (options.now && !(options.allowNonSecurity === true && backend.evidence === 'NON_SECURITY_TEST_DOUBLE')) throw new Error('INVALID_AUTHORITY_CLOCK');
  const started = deadlineMicros(authorityNow(options));
  onClockObservation?.(started);
  const deadline = deadlineMicros(expected.purge_at);
  if (!allowDestroyed && started >= deadline) throw new Error('RETAINED_READ_DENIED');
  const { randomUUID } = await import('node:crypto');
  const nonce = randomUUID();
  const current = await backend.current(expected.subject_id, nonce);
  if (!current || current.nonce !== nonce || current.subject_id !== expected.subject_id || current.key_ref !== expected.key_ref ||
    current.purge_at !== expected.purge_at || typeof current.authority !== 'string' || !current.authority ||
    typeof current.key_ref !== 'string' || !current.key_ref || current.key_ref.length > 512 ||
    typeof current.signed_attestation !== 'string' || !current.signed_attestation ||
    !['SCHEDULED_IRREVERSIBLE', 'DESTROYED'].includes(current.status) || (await backend.verify(current, nonce)) !== true) throw new Error('INVALID_DEADLINE_ATTESTATION');
  const now = deadlineMicros(authorityNow(options));
  onClockObservation?.(now);
  const observed = deadlineMicros(current.observed_at);
  if (now < started) throw new Error('RETAINED_READ_DENIED');
  if (observed > now || now - observed > 30_000_000n) throw new Error('STALE_DEADLINE_ATTESTATION');
  if (allowDestroyed) {
    if (now >= deadline && current.status !== 'DESTROYED') throw new Error('DESTRUCTION_ATTESTATION_REQUIRED');
  } else if (now >= deadline || current.status !== 'SCHEDULED_IRREVERSIBLE') throw new Error('RETAINED_READ_DENIED');
  return current;
}
