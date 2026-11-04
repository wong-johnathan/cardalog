# B8 retention — current software handoff and preserved prerequisite history

Current disposition: R5 revised-G02 SOFTWARE CANDIDATE ONLY. See
retention-r5-key-access.md for exact42ebcc35 implementation, accepted sole025
3d25769 merge947aa43, TDD failures/fixes,273 PostgreSQL/343unit/static/build/
negative-file verification, hashes and honest K01–K09/X01 matrix. Independent
exact-SHA retention review and explicit coordinator integration-HOLD release
remain REQUIRED. Real key/decrypt service, trusted-clock/identity enforcement,
irreversible destruction/backup/restore resistance and B8/release remain BLOCKED;
default authorities UNAVAILABLE, doubles NON-SECURITY, restore always sealed.
The R4 held-cursor RED and prior R2/R3 evidence below remain historical, not
unchanged-test green or retrospective acceptance of rejected candidates.

Task t_718224c3, branch cardalog/b8-retention, isolated workspace
/opt/data/cardalog-team/implementation/worktrees/b8-retention.

Starting contract SHA: e641c05d710b73c448e0cc6ef5aeb659a8874009.
Explicitly merged exact clean deletion handoff
5506eb4a6c3f3f0ea9e88727b886b2fe2edd97ca with --no-ff.
Merge SHA: a21fcab68eb0fa6e6f6fd849233262d4a255d0e8.
The evidence-only checkpoint SHA is recorded on the task after commit.

## Disposition

NOT COMPLETE. No retention production implementation or new tests were written.
The schema-owner handoff explicitly leaves required privileged retention SQL
seams outstanding (docs/b8/evidence/deletion.md:75–77). Those must be supplied
by the sole025 owner through the lead. Retention cannot implement them by
changing migrations/provisioners/shared contracts, granting direct raw access,
using a superuser repository, or duplicating compaction SQL.

This is an internal shared-interface dependency, distinct from the existing
external irreversible-key P1 launch blocker. It does not reopen the approved
option-A representation, request weaker security, or require paid infrastructure.
Independent key/envelope/queue work remains possible, but does not satisfy this
card's mandatory end-to-end database/restore/read/purge acceptance criteria.

## Observed missing shared interfaces

prisma/deletion-contract.ts:3–14 exports deletion entries and two retention
entries: retention_claim_cleanup_v1 and retention_finish_cleanup_v1. These are
sufficient for physical cleanup claim/ack orchestration, not the following:

1. Authorized retained evidence read/current-clock gate with audit privilege,
   exact microsecond deadlines, no ordinary raw table/staging grants, and no
   cursor/long-transaction bypass. Migration025's current-clock view is present;
   no narrowly audited privileged read recipe is handed off.
2. Journal delivery claim/ack/recovery with immutable event identity/times,
   fencing, bounded retry/quarantine and duplicate-event conflict handling.
3. Inventory registration/reconciliation and observed expiry updates for backup,
   object versions and journal; journal retirement must require verified expiry
   of pre-purge backup/object inventory. Unknown inventory must keep restore sealed.
4. Sealed restore application of current suppression events through the existing
   guarded deletion/compaction recipes, with credentials/session scrubbing and
   reconciliation before any traffic enablement. No deadline reset.
5. Bounded physical retained-payload purge and abandoned staging cleanup through
   closed admission, including atomic phase/checkpoint/queue transitions.

The owner must publish exact supported SQL signatures, capability registration,
ACL/body contracts and typed repository interfaces; this report does not invent
an API that another worker must silently accept.

Concrete permissions evidence: prisma/provision-deletion-owner.ts:14 grants the
NOLOGIN owner only INSERT for FinalizationJournalEvent and RetainedEvidence;
RetentionInventory is absent from deletionWrites. Guarded tables reject ordinary
writes. A direct UPDATE/DELETE implementation in retention would therefore be
both unauthorized and incompatible with current admission/ACL contracts.

Routing: comment469 on t_a2d9fb0f requests the missing interfaces; comment470 on
lead integration t_7cca9506 requests coordinator routing to the sole025 owner.
Do not put a correction task behind this retention card or its integration child,
which would create a prerequisite cycle. No follow-up card was self-assigned.

## Actual commands/results this run

- git status --short / git branch --show-current / git rev-parse HEAD: clean
  initial branch cardalog/b8-retention at exact contract SHA above.
- Parent worktree git status --short / git rev-parse HEAD: clean at exact5506eb4.
- git merge --no-ff 5506eb4a6c3f3f0ea9e88727b886b2fe2edd97ca
  -m 'merge: integrate exact deletion 025 prerequisite for retention': exit0,
  clean automatic merge, resulting a21fcab68eb0fa6e6f6fd849233262d4a255d0e8.
- git merge-base --is-ancestor 5506eb4a6c3f3f0ea9e88727b886b2fe2edd97ca HEAD:
  exit0.
- git diff --exit-code 5506eb4a6c3f3f0ea9e88727b886b2fe2edd97ca HEAD
  -- prisma src app tests: exit0. No implementation/schema/test difference.
- sha256sum migration025 and function-body-contract-025.json: exit0, respectively
  f7d330ca14f3f6dc6d2612600ed658adfaa87374694210563966f191c62e2c94 and
  70e1e3c5d4d31b682ee5b7206923efd452141cd260b3d3a6eb2422297babb7d3.
- node --test tests/lifecycle/key-deadline-checkpoint.mjs: exit0, 1 passed,
  0 failed, 0 skipped. Actual output: backup key decrypted ciphertext after
  active key unlink; irreversible expiry NOT PROVEN. File bytes unchanged.
- test -d node_modules: exit1. No dependencies installed/copied; this is not an
  infrastructure blocker claim. Existing pinned local tooling can be provisioned
  following TASK_PLAN once the shared SQL prerequisite is supplied.

No fresh PostgreSQL, unit, lint, typecheck or build run. Parent's138 PostgreSQL
and324 unit passes are upstream evidence only, not new retention verification.
No new behavior change means no red-to-green claim.

## Status matrix

| Obligation | State |
| --- | --- |
| Exact deletion025 merge/ancestry/checksum | VERIFIED this run |
| Negative filesystem-copy test | PASS1/1; proves unsafe unlink only |
| Existing cutoff view/deletion/cleanup queue | Preserved upstream implementation; not freshly PG-tested here |
| New retention orchestration/read/journal/restore/purge | NOT IMPLEMENTED; missing owner-supplied SQL contracts |
| New encryption/destruction/test-double evidence | NONE added |
| External authority/encryption/current journal | UNAVAILABLE; defaults unchanged and fail-closed |
| Exact-deadline destruction/worker-down/backup-copy resistance | BLOCKED; human-authorized service plus disposable integration and independent verification required |
| Combined integration/independent QA/B8 acceptance/release | NOT ACCEPTED; downstream remains gated |

No schema/provisioner/DTO/kernel/B4 edits, migration026, local key backend,
credentials, paid service, infrastructure installation, remote action, main write,
publication, deployment, or human-gate transition.

## Resumed run — software implementation complete, not B8 acceptance

Task t_718224c3 / b8-contract-r1. Reused clean evidence checkpoint
f5b3b04882f8bb0743627dcc5c3485272a2197ae. Read the coordinator's independent
correction acceptance and explicitly merged exact sole025-owner head
6da234d79458491ca42e4cdc9157f4e316e2022c using --no-ff. Resulting merge/start
47189fb6ad70a736db54d1aad71521a629c854d2; ancestry check exit0.
The five formerly missing SQL seams are now supplied by that parent.

Implementation commits:
- 5219cd3fc65a9ded52a66412bdc3466ffd16a500: fail-closed orchestration/tests.
- 8fc75e40e285171face63e0ec355992e80871e6f: self-review correction explicitly
  allow-lists external suppression-journal facts. This is the EXACT VERIFIED
  SOURCE SHA. Final handoff adds evidence/docs only; its SHA is on the task.

### Owned changes and integration seams

- key-deadline.ts preserves the original backend interface and unavailable
  default. New nonce-bound current verification binds subject, key, exact
  deadline, status, signature and observed time; malformed/false/nonboolean
  verification, replay, foreign identity, stale (>30s) and future assertions deny.
  Exact string microseconds are compared without Date rounding. The application
  clock is only an extra software check; PostgreSQL remains deadline truth.
- requireRetentionLaunch requires key, envelope and journal readiness, rejects
  every test double, has no testing override, and runs on the production path of
  RetentionFinalizationAuthority.prepare before any external effect. The existing
  production deletion worker also retains its default requireDeadlineAuthority.
- envelope.ts supplies a separate authenticated-envelope dependency and default
  UNAVAILABLE writer/open operations. RetentionEnvelopeWriter is passed to
  PgDeletionRepository; there is no local key, local crypto or fake production
  ciphertext backend. Real adapters must authenticate subject/evidence/version/
  key binding and their entire envelope inventory.
- RetentionFinalizationAuthority implements the existing deletion prepare
  interface: readiness, envelope inventory, exact event-id schedule, fresh key
  authentication, minimal journal put, fresh journal authentication. A schedule
  ACK alone is not evidence. All retained refs must match the subject key; a
  mismatch denies. Existing DeletionService handles uncertain COMMIT/recovery/
  quarantine without restamping, even after a possibly successful schedule.
- RetentionService.read uses the owner's restricted scalar SQL/audit gate,
  authenticates current key state before AND after external open, and wipes the
  returned byte buffer if the second gate fails. No new HTTP/operator endpoint,
  broad raw table grant or application-cleanup dependency was added.
- RestoreService imports one freshly authenticated external event plus current
  key state before calling the shared suppression/compaction recipe. Expired
  subjects require DESTROYED state. It progresses at most one bounded existing
  recipe per step, preserves imported immutable times and ALWAYS returns sealed.
  Caller acquires/renews the existing subject lease; discovery is not a lease.
- Journal worker uses exact event-id redelivery, fresh authenticated current
  journal state, SQL fenced ACK/retries and primary recovery after uncertain ACK.
  Only subject/event/effective/purge facts leave through put, not checkpoint,
  key-ref inventory or reconciliation digest. SQL owns max5/backoff/quarantine.
- Inventory reconciliation requires a fresh authenticated COMPLETE external
  manifest exactly matching registered IDs before observing assets. Unknown,
  duplicate, missing or unregistered assets fail; no truncation. Each observation
  is authenticated and fenced. Shared registration SQL owns <=30-day backup/
  object expiry and purge_at+30-day journal expiry/retirement prerequisites.
- Purge worker uses shared bounded due/purge and abandoned-staging recipes,
  verifies fresh checkpoint/fence, and does not confuse quarantined staging with
  completed-retention purge. Physical cleanup verifies exact fresh id/kind/ref/
  nonce receipts before SQL ACK. External deletion is idempotent by job id;
  stale/lost ACKs cannot extend deadlines or create a sixth executable attempt.

### Executed commands/results

Local pinned tools were absent initially. Compared pnpm-lock.yaml SHA256 with
the existing deletion worktree: both
cd12ed549751b253f1f35bbf85838956214ca1e44c95c0652788b5f0e5205149.
Copied its existing node_modules using cp -a into THIS worktree, then generated
the local Prisma client. No install, shared generated-client symlink, package,
lock/config edit or infrastructure change.

Preserved TDD failures (each command exit1):
- vitest orchestration test initially failed import before new modules existed
  (0 tests, not a PostgreSQL/security red): retention-red.log.
- Partial external inventory was incorrectly allowed to seal: 8 pass/1 fail in
  retention-adapters-red.log, then complete-manifest enforcement made it green.
- Wrong staging recipe: 5 pass/1 fail in retention-staging-red.log, now green.
- Truthy nonboolean verifier: 4 pass/1 fail in retention-malformed-red.log,
  now strict boolean and nonempty key checks green.
- Overbroad external journal payload: 5 pass/1 fail in
  retention-journal-minimum-red.log, now explicit projection green.
One early cutoff-wipe fixture expected a third clock call although the read has
two; corrected the injected clock to cross on the second, retaining the denial/
wipe assertions. One initial tsc exit2 was a widened mock status-string type;
annotated its return DeadlineAttestation. Subsequent tsc exit0. No test removed.

Focused unit command: node_modules/.bin/vitest run --config vitest.config.ts
tests/unit/b8-retention-*.test.ts: exit0, 11 pass across2 files, zero fail/skip.
Initial new PG file: exit0,4 pass/0 fail/0 skip (retention-pg-first.log).
First broad candidate5219:153 pass/27 files,0 fail/skip (retention-candidate-pg.log).

Final exact-source8fc75e4 commands, in sequence (both exit0):

    CARDALOG_DISPOSABLE_DB=1 node docs/b8/evidence/run-deletion-focused.mjs tests/db/lifecycle/deletion-*.test.ts tests/db/lifecycle/retention-*.test.ts tests/db/schema/*.test.ts
    node docs/b8/evidence/run-deletion-candidate-gates.mjs

retention-final-pg.log:153 pass,27 files,0 fail/skip. Real pinned PostgreSQL
170006, disposable loopback cluster/synthetic schemas with real restricted LOGIN;
exclusive gate waited47ms, quiet window117ms, foreign_work_seen=false,
gate duration172631ms. Covers new4 adapter tests plus preserved SQL cutoff at
equality/microseconds/long transaction, committed audit/raw denial, journal
concurrency/retries/quarantine, inventory/journal retirement, sealed restore,
bounded rollback/staging/purge and fifth-attempt cleanup regression. Includes
fresh full migration install and seeded001-024->025 upgrades.

retention-final-gates.log: exact candidate SHA printed;24 historical migrations
byte-identical; prisma generate, eslint . --max-warnings 0, tsc --noEmit,
tsc -p tsconfig.worker.json, vitest, next build --webpack, negative filesystem
test and git diff --check each exit0. Unit335 pass across44 files,0 fail/skip;
build44 static pages. Gate waited33ms, quiet206ms, foreign_work_seen=false,
duration150860ms. Negative key test1 pass/0 fail/0 skip: copied key STILL decrypts
after unlink, so irreversible expiry NOT PROVEN. Negative test bytes unchanged.
Commands are project-local binaries rather than unavailable pnpm CLI.

Read back unchanged parent SQL hashes:
- migration025:5674c9600655fbde574b0dd6fa14e083b3b0d62aa98a4180b8048ed9fbad5d22
- body025:56975ce9ed16af7394174417450f9a9ffa20be7ebd18999267784747638c7f07
- protected025:d9798fd1137b233fbf3ee80d65df1ea2ba22f7ff1cc637b63dfaa4192322c9b1

git diff --exit-code against exact6da234d for all prisma, shared DTO, existing
service/projection, negative-key test and retention-characterization bytes: exit0.
No schema/provisioner/kernel/B4/shared SQL edits or migration026. No hotspot edits
beyond the exclusively allocated key-deadline.ts; no concurrent sibling writer.

### Implemented / NON-SECURITY / BLOCKED matrix and limits

| Obligation | Disposition |
| --- | --- |
| Orchestration, default fail-closed readiness/read/finalization | IMPLEMENTED; fresh unit and real restricted PostgreSQL tests PASS |
| Current-clock SQL cutoff, bounded purge/staging, retries/fences, inventory expiry | Parent implementation REUSED; freshly PG verified; software invariants only |
| Fresh attestation validation, envelope/journal/inventory/cleanup progression | NON-SECURITY doubles only; synthetic byte/callbacks do not sign, encrypt or delete external copies |
| Restore suppression/credential scrub through compaction | Software PG PASS; always sealed; NOT real backup restoration/unsealing proof |
| Exact purge_at irreversible key destruction with workers down / backup-copy resistance | P1 BLOCKED; no authorized implementation, no attestation evidence |
| Actual envelope crypto, non-rewindable journal, object/version/backup expiry/delete | UNAVAILABLE / NOT TESTED; no local substitute |
| Whole B8, integration, independent QA, release | NOT ACCEPTED; existing downstream lanes must run |

Read denial cannot revoke plaintext already delivered, erase process/swap copies,
defeat a superuser/raw backup or rewindable clock, or prove exact-deadline key
destruction. Buffer wiping is best-effort local hygiene, not cryptographic erasure.
EXTERNAL_VERIFIED is a trusted adapter classification, never itself proof; no such
adapter is supplied. Every implemented success path authenticates current state
through that future adapter; tests opt into NON_SECURITY_TEST_DOUBLE explicitly.

There is deliberately NO traffic-unseal API. Complete external journal enumeration
(including deletions absent from the restored DB), a network-denied restore gate,
global inventory/stock/FK/clock reconciliation and credential nonresurrection must
be independently exercised before traffic. Per-event RECONCILED is NOT permission
to unseal. Restore after destroyed keys with real envelope/compaction also needs
external disposable proof; synthetic resealing is not a solution to that seam.

Worker functions are bounded callable steps, not a newly installed daemon/timer.
src/worker/index.ts remains the upstream module-graph stub. Integration owns actual
worker command/packaging/CI parity; no hourly scheduling or <=1h physical-cleanup
SLA is established here. Cleanup lost-ACK/stale failures remain fail-closed; same
opaque job may be redelivered after lease expiry, and a DONE row is not reclaimed.
No Docker/image/browser/external CI or full combined application DB gate ran in
this slice. The153-test focus is NOT the whole repository DB acceptance gate.

Remaining P1: human-authorized concrete KMS/HSM/service with independently verified
non-rewindable irreversible exact deadline (not reversible disable), authenticated
fresh state, real envelope crypto, finite external journal/backup/version inventory,
disposable worker-down/copy/restore tests, network gate and independent exact-SHA
verification. No paid services, credentials, installation, remote/main/push/PR,
deployment or human-gate action was taken. Existing original B8/release remain
blocked; complete this SOFTWARE implementation phase only to release integration
t_7cca9506 then independent QA t_bcf7ecbc. Do not request duplicate same-card review.

## R2 recovery — reviewed software defects corrected, fresh gates PASS

Supersedes the software candidate92c4f2f above, not its external capability limits.
Recovered commits preserved without reset/rewrite:
- 5ed9226a78d081d0647440609af3b21ed48d6cf0 fixes R1/R2 and adds six PG regressions.
- 0e8f19424396d38b97a138f096c860652fa52c9e types the retry fixtures for strict tsc.
  This is the exact freshly VERIFIED SOURCE SHA. Final handoff commit adds only
  docs/log evidence; its exact SHA is recorded in the task transition.

R1: reconcileRetentionInventory authenticates a fresh COMPLETE manifest on every
call, including all-terminal retries, then skips observation/UPDATE of terminal
DELETED rows as required by025. Partial progress remains durable; subsequent
backup-to-journal retirement can proceed without STALE_INVENTORY_FENCE. Tests
reject an incomplete manifest after partial success and verify terminal fences
remain identical across retries. Runtime raw UPDATE remains denied.

R2: RestoreService calls shared finishRestore for RECONCILING, DELETED_COMPLETE
and PURGED before completion/purge/inventory decisions. Completed imported
suppression must become APPLIED, and raw-state reconciliation must pass. Tests
cover pre-purge DELETED_COMPLETE, newly imported PURGED suppression/retry, and
both completed phases rejecting resurrected staging via RestoreService. Broken
backup state is seeded by migrator-only fixture access; restricted LOGIN cannot
read it. No production DML bypass or shared SQL change was added. All results
remain sealed:true; per-event reconciliation never authorizes network unsealing.

### Preserved diagnostics and fresh execution

Recovered retention-r2-red.log: focused real PG exit1,4 passed/6 failed before
the correction (two STALE_INVENTORY_FENCE, two SCRUBBING instead of APPLIED,
two raw-state rejections incorrectly resolved). retention-r2-green.log preserves
focused green. retention-r2-candidate-pg.log preserves159/159 PG on5ed9226.
retention-r2-candidate-gates.log preserves the first strict tsc exit2 on that
commit;0e8f194 corrects fixture types without weakening assertions. Quota-wall
respawns did not discard recovered commits/logs. This recovery added no further
behavior change and did not repeat the already-preserved red step artificially.

Fresh commands run sequentially on0e8f194, both exit0:

    node docs/b8/evidence/run-deletion-candidate-gates.mjs > docs/b8/evidence/retention-r2-final-gates.log 2>&1
    CARDALOG_DISPOSABLE_DB=1 node docs/b8/evidence/run-deletion-focused.mjs tests/db/lifecycle/deletion-*.test.ts tests/db/lifecycle/retention-*.test.ts tests/db/schema/*.test.ts > docs/b8/evidence/retention-r2-final-pg.log 2>&1

- Final gates:24 historical migrations BYTE_IDENTICAL; Prisma generate, eslint
  --max-warnings0, tsc --noEmit, worker tsc, unit335/335 across44 files, Next
  production build44 static pages, negative filesystem1/1 and diff check all
  exit0. Zero failed/skipped tests. Exclusive gate waited3ms, quiet6ms,
  foreign_work_seen=false, duration97647ms.
- Final PG:159/159 across27 files, zero fail/skip, PostgreSQL170006 disposable
  loopback cluster, synthetic schemas and real restricted LOGIN. Includes all10
  orchestration tests, fresh install/upgrade, current-clock cutoff/raw denial,
  queues/fences/retries and all six R1/R2 regressions. Exclusive gate waited5ms,
  quiet6ms, foreign_work_seen=false, duration148106ms. Focus is NOT the full
  combined application DB acceptance gate, which remains integration-owned.
- git merge-base --is-ancestor6da234d HEAD:exit0; existing explicit merge47189fb
  remains. git diff --exit-code6da234d HEAD -- prisma:exit0, and negative test
  comparison against92c4f2f:exit0. All025 hashes remain as recorded above.
- An audit command first requested nonexistent protected-function-contract-025.json
  and exited1; corrected read of actual protected-objects-025.json matched the
  expected d9798fd... hash. This was a filename lookup error, not schema drift.

Final logs SHA256:
- retention-r2-final-gates.log:3a14d8842db36d74ea17c7f6c142d78be7c715f18f9d5257578337e2fc52310c
- retention-r2-final-pg.log:64aa9c322ede1185a532c74ea10ea20fef48bb9c3f7b397fd0da2a501a3c58f3

### Current disposition matrix

| Category | Evidence/status |
| --- | --- |
| IMPLEMENTED | R1 terminal inventory resume and R2 shared completed-restore validation; real restricted PG regressions and complete local gates PASS |
| NON-SECURITY | External manifest/key/journal/envelope/delete doubles and synthetic bytes prove orchestration only; no external signatures, encryption, expiry or destruction exercised |
| BLOCKED P1 | Concrete human-authorized irreversible non-rewindable KMS/HSM/service, real envelope/journal/backup/object adapters, worker-down/copy/restore disposable integration and independent verification |
| DOWNSTREAM | Exact-head lead integration/full DB/worker packaging/CI parity and independent QA; no B8/release acceptance |

All defaults remain UNAVAILABLE; final-launch readiness rejects doubles. Restore
has no traffic-unseal API. Read denial cannot revoke delivered plaintext, defeat
backup/superuser/clock rewind or prove exact-deadline destruction. Worker entry,
hourly scheduling and <=1h physical SLA remain unproved, as above. No new schema,
shared DTO/provisioner/kernel/B4/UI/config edits, install, credentials, external
service, push/PR, main write, deployment or human-gate action. Changed source
since92c4f2f is only lifecycle/{retention,restore}.ts and the allocated PG test.
Completion releases the pre-existing integration lane, not a second review lane.

## R3 multi-journal correction — current handoff (supersedes R2 acceptance claim)

Independent review rejected e49eaf511cec5be694054b264d5a960bb2a8c5bc for a
remaining multi-JOURNAL deadlock; its R2 restore correction remains preserved.
The coordinator recorded independent ACCEPT_FOR_RETENTION_REBASE for sole025
f7410c450ecb8e0239c10c48a33dba168a693f45 before this run resumed.

Explicit merge command, exit0:

    git merge --no-ff f7410c450ecb8e0239c10c48a33dba168a693f45 -m "merge: accepted sole025 multi-journal retirement correction"

Merge SHA 5b619ece04c303d4163cc2bfccb665e6542fe42f, from clean e49eaf5.
Verified source SHA f613bc53672cd5f5a2d865e1dbfd94046dd29d8b adds only the
allocated tests/db/lifecycle/retention-orchestration.test.ts regression (63 lines).
Final handoff commit adds documentation/logs only; exact SHA is in the task handoff.
No retention-authored migration/schema/shared SQL changes: the exact owner merge
supplies the atomic full-inventory reseal after terminal JOURNAL retirement.

### New higher-level restricted-LOGIN regression

NON-SECURITY external adapter doubles, real PostgreSQL guarded recipes:

- Register one backup and two expired journals. Authenticate the complete manifest,
  observe backup deletion and journals PRESENT, then seal the inventory.
- Invoke reconcileRetentionInventory with journal retirement observations. Its
  first guarded observation commits normally. A test-only repository wrapper
  executes the second guarded observation in a real restricted LOGIN transaction,
  rolls it back and throws an interruption. No alternate production recipe.
- Assert first retirement persists, second remains byte-for-byte/fence identical
  to pre-attempt PRESENT state, and the exact complete inventory seal digest is
  already refreshed. This specifically detects the former seal-loss deadlock.
- Reject missing terminal ID, duplicate IDs and unknown extra ID before any new
  observation. Reject stale terminal fence and raw SELECT/UPDATE with42501.
- Retry through the ordinary repository: only remaining journal is observed;
  terminal backup/first journal rows and fences stay unchanged; both journals
  converge to DELETED and returned digest equals exact DB row-aggregate digest.
  An all-terminal retry still authenticates a fresh complete manifest, performs
  no observations and preserves rows/digest.

Initial focused command exit1:10 passed/1 failed/0 skipped. The only failure
was final whole-response equality comparing verified_at, which correctly changes
on fresh reconciliation. Corrected assertion compares verified/item_count/digest;
exact rows/fences/digest checks remain. This diagnostic is preserved in
retention-r3-focused.log. It is NOT the original defect's red evidence: upstream
deletion-r5-red.log preserves that red->green SQL correction. This run adds tests,
not a new production behavior change or a fabricated pre-fix execution.

### Fresh final verification (on exact f613bc5 source)

Commands, run serially, both exit0:

    CARDALOG_DISPOSABLE_DB=1 node docs/b8/evidence/run-deletion-focused.mjs tests/db/lifecycle/deletion-*.test.ts tests/db/lifecycle/retention-*.test.ts tests/db/schema/*.test.ts tests/db/transactions/closure-inventory.test.ts tests/db/transactions/function-body-drift.test.ts tests/db/transactions/subject-fence.test.ts > docs/b8/evidence/retention-r3-final-pg.log 2>&1
    node docs/b8/evidence/run-deletion-candidate-gates.mjs > docs/b8/evidence/retention-r3-final-gates.log 2>&1

- PostgreSQL174/174 across30 files, zero failures/skips, including11 higher-level
  orchestration tests. Disposable PostgreSQL170006, isolated synthetic schemas
  and real restricted LOGIN. Fresh/upgrade, cutoff, raw privacy, journal/inventory,
  restore, purge/queue and additive shared contract regressions pass. Exclusive
  gate quiet window foreign_work_seen=false; total165915ms. Not the full combined
  application DB gate; integration still owns that gate.
- Prisma generate, eslint --max-warnings0, app tsc --noEmit, worker tsc, unit
 335/335 across44 files, Next build44 static pages, unchanged negative filesystem
  test1/1 and git diff --check all exit0; zero test failures/skips. Exclusive gate
  foreign_work_seen=false; total117698ms. Historical001-024 all BYTE_IDENTICAL.
- git diff --exit-code f7410c4 HEAD -- prisma:exit0; git diff --exit-code e49eaf5
  HEAD -- src app tests/lifecycle/key-deadline-checkpoint.mjs:exit0. Existing
  R2 restore and complete external manifest authentication remain unchanged.

SHA256 readback:

    migration025 64c92524f60c4f9374e28821f693de88f895a1bb595f8c5a26ecf382341913b9
    body025 22e414e56cf035e89853aa91806d348228b5b712baf4727dfcbbf7bed3649e99
    protected025 d9798fd1137b233fbf3ee80d65df1ea2ba22f7ff1cc637b63dfaa4192322c9b1
    retention-r3-final-pg.log 8feaaacb572ec803fbc7f399354e4806f93af16a1ec2d48c288d7696cff1740e
    retention-r3-final-gates.log a86985e34fd6c8b08f3988d226ede824da2e0e482d507ef70b20ad2a1d8e00ea

### Current status matrix and next gate

IMPLEMENTED/TESTED: software multi-journal interrupted/retry orchestration against
accepted owner SQL, fresh complete manifests, exact digest, terminal fences and
raw ACL negatives; existing R2 restoration guards and default denial preserved.
NON-SECURITY: synthetic bytes/key/envelope/journal/inventory/cleanup doubles prove
orchestration, never authenticated external encryption/destruction/asset expiry.
BLOCKED P1: human-authorized concrete irreversible non-rewindable deadline service
plus real envelope/current journal/backup/object adapters, disposable worker-down,
copy/restore integration and independent verification. Defaults stay UNAVAILABLE;
final launch rejects test doubles. Restore stays sealed, never authorizes traffic.
DOWNSTREAM: independent exact-SHA correction review BEFORE accepted integration;
full combined integration, worker/packaging/CI parity, independent QA and human
release. Existing integration diagnostic5ef272a/run1042 is not accepted. No hourly
daemon/<=1h physical-cleanup SLA, Docker/image/browser/remote CI or external
security verification performed here. SQL denial cannot revoke already delivered
plaintext or defeat raw backups/superusers/rewound clocks. No install, credentials,
paid service, publication, push, PR, main write, deployment or human-gate action.
Slice completion releases existing downstream lanes for their assigned gates only,
not B8 acceptance or release, and does not confer independent self-approval.
