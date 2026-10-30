# B8 deletion — migration025 implementation handoff

Latest corrected025 retention SQL handoff: [deletion-r3.md](deletion-r3.md),
verified implementation 5bdbd809c8dd98f24a01a02ba00c82d4a0ac2f59.
That correction supersedes the SQL deferral below and supplies updated hashes;
the prior implementation/evidence remains preserved here as history.

Current continuation supersedes the historical partial-checkpoint claims below.
Verified implementation SHA: 556bcce27f8d6885375f0db936f5d0de059a47e5.
Completion SHA may add only this evidence update and module-load smoke script;
the exact implementation tree comparison is recorded on t_a2d9fb0f.
This is a developer slice, NOT independent QA, B8 acceptance or release approval.

Implemented: consolidated 025; guarded independent acquisition/business and
detached conversation projections; dedicated NOLOGIN owner; exact-row private
executor with current fence/CAS; bounded repository; authenticated CSRF request
route; callable one-step worker; default envelope/finalization refusal; six UTC
calendar-month microsecond finalization; exact-event lost-ACK recovery. Surviving
lot cost corrections/resales and seller financial corrections execute through
the existing real services after compaction. Both later deleting removes the
last owner projection. Photos enqueue opaque photo handles, NOT legacy keys
embedding subject/listing identity. External adapter must resolve staging/final
versions; missing inventory remains sealed, never a fabricated deletion ACK.

Migration SHA256: f7d330ca14f3f6dc6d2612600ed658adfaa87374694210563966f191c62e2c94.
025 body manifest SHA256: 70e1e3c5d4d31b682ee5b7206923efd452141cd260b3d3a6eb2422297babb7d3.
025 protected objects SHA256: 17a5bbaa84f585c76f78fdf301b41c2ed45d0876702a0da7807003103ccc7e20.
Historical001–024 checked against PREREQUISITES.json, unchanged. Accepted
022–024 manifests are unchanged; function-body-contract.ts composes additive025.

Executed evidence:
- run-deletion-artifacts.mjs: exit0, real disposable PostgreSQL170006.
- Final focused lifecycle + all schema tests: exit0,138 pass/24 files/0 skips,
  deletion-candidate-pg-green.log. Exclusive gate/quiet window, no foreign work.
  Includes empty installs, seeded024->025 upgrade, calendar/non-UTC/microseconds,
  long transaction cutoff, real restricted LOGIN raw denial, concurrent CAS,
  explicit precommit rollback, lost final COMMIT ACK and both deletion directions.
- run-deletion-candidate-gates.mjs: serialized byte audit, generation, lint,
  app and worker tsc, unit, Next build, negative file-key test, diff check.
  Exact implementation candidate rerun:324 unit/42 files/0 skips, Next44 pages;
  all commands exit0. Logs: .verification/b8-deletion/exact-candidate-gates.log
  and exact-candidate-pg.log (138/24/zero skips; PostgreSQL170006). Both exclusive
  quiet-window executions passed. Compiled worker real Node module-load smoke
  also exited0: node --conditions=react-server docs/b8/evidence/load-deletion-worker.mjs.
  Server condition is required by existing server-only imports, not a scheduler.
- Retained red logs are intentional historical evidence, not current green claims.
  Revoke-order red reproduced a remaining live session row; SQL now removes
  Session/AuthToken atomically before ACCESS_DISABLED. Schema/ACL red inventories
  were updated additively for nine new guarded tables and closed025 entries,
  without deleting ordinary guard negatives. Initial worker tsc extension error
  was fixed with NodeNext .js imports and direct existing authority readiness.

Shared API for retention (must merge exact completion SHA, not branch tip):
- PgDeletionRepository in src/server/lifecycle/projection.ts implements the
  DeletionRepository interface in service.ts: read, disable, project(limit1..100),
  reconcile, finalize(prepare), recoverFinalization, quarantine. Envelope writer
  seal(subjectId,opaqueId,1,Uint8Array) returns ciphertext+key_ref. Default throws;
  no encryption implementation is supplied. Plaintext buffer is zeroed finally.
- DeletionCheckpoint has decimal-string fence/version and exact UTC microsecond
  timestamp strings. Never use Date/millisecond round trips as deadline truth.
- All exact SQL signatures: prisma/deletion-contract.ts. Internal signatures
  and deletion_context must NEVER be granted to LOGIN. provisionDeletionOwner
  is separate from product registration; install025 before enabling writers.
- DeletionEnvelope PK(subject_id,phase,opaque_evidence_id), ciphertext/key_ref/
  schema_version1; no ordinary SELECT. Final transaction moves staging into
  RetainedEvidence and inserts FinalizationJournalEvent, then removes staging.
- FinalizationJournalEvent event_id PK, subject_id UNIQUE, exact immutable event
  times; status PENDING|DELIVERED|QUARANTINED, attempts0..5,next_attempt. This DB
  delivery ledger is NOT an external non-rewindable journal.
- RetentionInventory kinds BACKUP|OBJECT_VERSION|JOURNAL; opaque_ref UNIQUE per
  kind, subject optional, created/expires/observed_deleted, status, attempts,
  next_attempt,fence. Backup/object maximum720h, journal constraint is validated
  against committed purge_at+30days. PhysicalCleanupQueue kinds CIPHERTEXT|
  OBJECT|RECEIPT|HASH|LINK, unique(kind,opaque_ref), cutoff,state,next_attempt,
  run_id,lease_until,fence,attempts0..5,last safe error.
- retention_claim_cleanup_v1(limit1..100) / retention_finish_cleanup_v1(id,run,
  fence,success,safeCode) require RetentionSweep.v1/SUBJECT_EFFECT registration;
  use SKIP LOCKED,60s lease,monotonic fence,bounded jitter/retries/quarantine.
  Success is an adapter assertion, NOT independently proved external erasure.
- Additional privileged read/journal/inventory/purge/restore SQL seams needed by
  retention must be returned to this sole025 owner through the lead; no direct
  table grants, second migration or sibling shared-schema editing is authorized.

Status matrix / limitations:
- IMPLEMENTED/real PG: deletion software, closed recipe guards, raw access
  denial, typed survivor preservation and atomic finalization/event recovery.
- NON-SECURITY: explicitly synthetic envelope bytes and injected prepare callback
  in progression tests. No ciphertext authenticity/external schedule proof.
- BLOCKED external: authenticated encryption, irreversible exact-deadline key
  destruction, worker-down execution, backup-copy resistance and external journal.
  Default production authority/envelope cannot finalize; original B8 stays blocked.
- DOWNSTREAM: retention attestation/read wrapper, staging abandonment/replay,
  journal delivery, sealed restore and physical purge integration. No production
  objects/backups were accessed. Full combined DB gate, independent QA, Docker,
  browser/listening-route and CI verification belong to integration/QA. Callable
  worker compiled/tested; existing standalone worker entry remains its documented
  legacy stub, not an exercised deployment scheduler. No deployment claim.
- No push/PR/main write, install, paid service, credentials or UI/config change.

## Historical partial checkpoints (superseded, preserved as evidence)

## Renewed execution: orchestration core only, still incomplete

Renewal starts at d2e12356b46d161f83f567e1af24e60ab1957ed0. The renewed
allocation is authorized; the historical exhausted-allocation statements below
are superseded and are NOT an outstanding permission blocker.

Added src/server/lifecycle/service.ts and
tests/unit/b8-deletion-orchestration.test.ts. The service executes ONE bounded
step per call, checks checkpoint identity/run/fence/version/phase/cursor, refuses
quarantined work, sequences disable before projection, validates a 1..100 batch
limit, reconciles before finalization, and defaults finalization to UNAVAILABLE.
Its finalization callback freezes the exact PostgreSQL timestamp/event proposal,
compares the reconciled key inventory, calls the injected authority once, and
recovers a lost ACK using the same event and exact timestamp strings. Unknown or
rolled-back DB outcome after a possible external prepare requires quarantine,
including the original proposal, not a later schedule. External error text is
not propagated in the reconciliation-required error/cause.

IMPORTANT: DeletionRepository is an interface, NOT an implemented PostgreSQL
repository. This core is NOT wired to an HTTP route or production worker. The
injected finalization interface is NOT an external authority implementation.
All 30 new passing tests use explicitly NON-SECURITY orchestration doubles;
they prove branch/order/recovery behavior ONLY, not pending-role SQL locking,
fencing, transactional atomicity, encrypted inventory or irreversible expiry.
No migration025/checksum/table API/compaction recipe exists at this checkpoint.
Do not release retention/integration/F3 or claim the requested task is complete.

Executed from this worktree:

- node docs/b8/verify-prerequisites.mjs: exit0,24 historical migrations
  byte-identical; required ancestry PASS.
- CARDALOG_DISPOSABLE_DB=1 node docs/b8/evidence/run-deletion-cutoff-contract.mjs
  > docs/b8/evidence/deletion-renewed-red.log 2>&1: exit1; actual PostgreSQL170006,
  exclusive suite gate/foreign_work_seen=false. Four PASS/two FAIL/zero skips.
  The same view/current-clock failures remain, not a renewed input question.
- node_modules/.bin/vitest run --config vitest.config.ts
  tests/unit/b8-deletion-orchestration.test.ts: initial exit1, missing service
  import (deletion-orchestration-red.log). First implementation run also failed
  importing server-only; added the established test-only server-only mock.
  Final focused run exit0,30 PASS/zero skips. No claim that this missing-module
  red is a PostgreSQL behavior red-to-green.
- node_modules/.bin/tsc --noEmit: exit0.
- node_modules/.bin/eslint src/server/lifecycle/service.ts
  tests/unit/b8-deletion-orchestration.test.ts --max-warnings 0: exit0.
- node docs/b8/evidence/run-deletion-checkpoint-gates.mjs
  > docs/b8/evidence/deletion-renewed-checkpoint-gates.log 2>&1: exit0,
  exclusive quiet window,foreign_work_seen=false,88973ms. All nine commands
  exit0: prerequisite audit, Prisma generation, full lint, app+worker typechecks,
  322 unit tests/41 files/zero skips, Next build43 pages, unchanged negative
  copied-key test1/1, git diff --check. This is NOT the full database gate.

Current status matrix:

| Obligation | Status |
| --- | --- |
| Core bounded orchestration/recovery algorithm | IMPLEMENTED;30 NON-SECURITY unit cases |
| Production repository/route/worker wiring | NOT IMPLEMENTED |
| Migration025/schema/body/ACL/closed compaction | NOT IMPLEMENTED |
| Current-clock cutoff | FAIL on actual disposable PostgreSQL |
| Counterpart persistence/resale/corrections/raw privacy | NOT TESTED |
| External envelope/journal/key destruction/backup/restore | BLOCKED/NOT TESTED, unchanged |
| Task/B8/release acceptance | NOT COMPLETE/NOT ACCEPTED |

No new semantic blocker was discovered. The remaining authorized implementation
is still required; this checkpoint must not be treated as a completed task or
as justification to reopen resolved DTO/test permissions. No external action,
main write, push, PR, deployment, installation or fake encryption occurred.

The following resumption sections are historical evidence only.

## Resumption after coordinator assertion authorization

Start SHA: 1528f2fe9fac8df49679bada925a828894837dcd. The coordinator's
2026-10-29 comment explicitly authorizes changing only the obsolete view-definition
expectation in retention-characterization.test.ts. Applied that change: require
clock_timestamp() and exclude now(). Calendar cases, expired/raw-row observations,
synthetic-data labeling and historical evidence are unchanged. The previous
frozen-test blocker is RESOLVED; it must not be cited as an outstanding question.
The DTO/ownership questions are also resolved. Option A remains fixed.

Fresh execution:

- CARDALOG_DISPOSABLE_DB=1 node docs/b8/evidence/run-deletion-cutoff-contract.mjs:
  exit1; PostgreSQL170006, exclusive suite gate, foreign_work_seen=false.
  Four calendar tests PASS; two cutoff tests FAIL; zero skips. The long
  transaction still returns one row after the database proves its cutoff has
  passed. The authorized view assertion fails because installed001–024 still
  contains now(), not clock_timestamp(). This is an implementation failure,
  not a remaining permission contradiction. Output: deletion-cutoff-authorized-red.log.
- node docs/b8/evidence/run-deletion-checkpoint-gates.mjs: exit0; exclusive
  gate, foreign_work_seen=false,100705ms. All nine steps exit0: prerequisite
  audit (24 byte-identical migrations), Prisma generation, lint, app typecheck,
  worker typecheck,292 unit tests/40 files (zero skips), Next build/43 static
  pages, unchanged negative key-copy test1/1 (zero failures/skips), diff check.
  Output: deletion-authorized-checkpoint-gates.log. This runner deliberately
  does NOT run the database tests; its green result is not a green DB gate.
- git diff --check: exit0. No production/schema/migration changes this resumption.

No025-bearing handoff exists. No repository/table API has been implemented.
The earlier DTO validators are still not wired into runtime services. Pending
gates, disable/revoke, fenced batch projection, counterpart detachment,
reconciliation, finalization/lost-ACK recovery, restricted-login ACLs and
retention bookkeeping remain NOT IMPLEMENTED/NOT TESTED. The live-clock fixture's
end-of-month invertibility limitation noted below also remains unresolved.
No placeholder025 or synthetic encryption was introduced to conceal these gaps.

Execution disposition: NOT COMPLETE. This card already records two prior
deliberate local attempts and retains the explicit max2-attempt constraint.
The current permission resolved the specific test assertion conflict; it did
not supply a new finite attempt allocation for the remaining implementation.
Escalate execution budget/allocation to the coordinator/lead rather than
self-delegate, revive archived auto-decomposition children, or claim completion
from green unrelated gates. Retention/integration/F3 must stay gated until an
actual tested025-bearing implementation is delivered. This is not a request
to revisit option A, weaken cutoff tests or obtain a product redesign.

Status matrix for this resumption:

| Obligation | State |
| --- | --- |
| Frozen-test ownership contradiction | RESOLVED, authorized assertion applied |
| Current-clock view / long transaction | FAIL, actual disposable PostgreSQL |
| Historical001–024 identity / local non-DB gates | PASS as enumerated above |
| Migration025 / guarded projection / production orchestration | NOT IMPLEMENTED |
| Test fixtures / copied-key negative test | NON-SECURITY; not encryption/destruction proof |
| External envelope/journal/key destruction/backup/restore | BLOCKED/NOT TESTED, unchanged |
| B8/release acceptance | NOT ACCEPTED; no publication/deployment |

The remainder of this document is historical evidence, not a fresh claim that
the now-resolved compatibility questions still block implementation.

## Current attempt: resolved DTO contract, new frozen-test collision

Task t_a2d9fb0f, branch cardalog/b8-deletion, isolated workspace
/opt/data/cardalog-team/implementation/worktrees/b8-deletion.
Start: 2bfd61c031b0afa22e2ff3dc1230583e34a7094d. Exact new checkpoint SHA is recorded on the task after commit.

The coordinator's 2026-10-29 compatibility comment resolves the two earlier DTO/ownership questions below. Option A is fixed. Implemented only the additive DTO validation layer so far:

- src/contracts/deals.ts: strict CompactedSellerTerminalSchema / CompactedBuyerTerminalSchema, discriminated CompactedTerminalSchema, SellerStatusSchema / BuyerStatusSchema and types. Separate owner-private terminal facts; no fabricated listing/revision/version/due history. Completed seller business requires its ledger reference; completed buyer business requires matching agreed acquisition facts; cancellation forbids both. Active reservation DTOs unchanged.
- src/contracts/social.ts: strict DetachedMessageSchema, DetachedThreadSummarySchema, DetachedThreadSchema and types. Only owner identity and variant context; deleted-party event has no body or sender identity. Owner-authored text and own bodyless enquiry/system events remain distinct. No changes to active schemas.
- tests/unit/b8-deletion-projections.test.ts: initial24 tests RED (missing schemas); final25 PASS, including own enquiry preservation. These validate DTOs only, NOT projection persistence/authorization or read/send/ACK service behavior.

No migration025, schema/provisioner/body manifest, compaction recipe, service-path branch, orchestration, finalization or retention API was implemented. No placeholder migration or runtime key backend was created. The new schemas are not yet wired into status/read services. Do not release retention/integration/F3 from this checkpoint.

### Precise new blocker (lead comment457)

TASK_PLAN.md line35 explicitly keeps tests/db/lifecycle/retention-characterization.test.ts unchanged. That test's line43 requires pg_get_viewdef(ReadableRetainedEvidence) to contain now(). IMPLEMENTATION_CONTRACT.md line56 requires025 to replace now() with a current non-transaction-frozen clock. Both cannot be green honestly. Request narrow authorization to update that obsolete view-definition assertion to require clock_timestamp()/exclude now(), preserving historical observations here and all calendar/expiry assertions. This is a test-ownership/compatibility disposition, not a request to weaken a security requirement or change option A.

### Executed commands/results this attempt

1. node_modules/.bin/vitest run --config vitest.config.ts tests/unit/b8-deletion-projections.test.ts: exit1,24 failed/0 skipped before implementation. Missing schemas are the intentional TDD red. Subsequent focused run exit0,25 passed/0 failed/0 skipped.
2. Initial node docs/b8/evidence/run-deletion-cutoff-contract.mjs without opt-in: exit1 BEFORE starting PostgreSQL (CARDALOG_DISPOSABLE_DB=1 required). No DB claim from this attempt. The actual command is next.
3. CARDALOG_DISPOSABLE_DB=1 node docs/b8/evidence/run-deletion-cutoff-contract.mjs: exit1. Actual disposable PostgreSQL170006; exclusive suite gate, no foreign heavy work. New deletion-cutoff-contract.test.ts FAILS: after PostgreSQL confirms clock_timestamp()>=purge_at within a transaction begun before the deadline, ReadableRetainedEvidence returns1 instead of0. Existing retention-characterization.test.ts:5 PASS. Total5 passed/1 failed/0 skipped. Real view/software defect, not key-expiry proof. Synthetic ciphertext bytes, migrator fixtures only; no restricted-runtime security acceptance.
4. Focused eslint exit0, initial app tsc exit2 due deleting a required test-object property; replaced that construction with destructuring. No production error hidden; full checks below pass.
5. node docs/b8/evidence/run-deletion-checkpoint-gates.mjs: exit0 under one exclusive gate/quiet window (foreign_work_seen=false,103962ms). It executed each command below, all exit0:
   - node docs/b8/verify-prerequisites.mjs:24 byte-identical migrations001–024, required ancestry audit PASS.
   - node_modules/.bin/prisma generate.
   - node_modules/.bin/eslint . --max-warnings 0.
   - node_modules/.bin/tsc --noEmit.
   - node_modules/.bin/tsc -p tsconfig.worker.json.
   - node_modules/.bin/vitest run --config vitest.config.ts:292 passed/0 failed/0 skipped,40 files. This branch has not merged sharing parent's test-only head9fa9055 (integration owns explicit consumption), so counts differ from that sibling.
   - node_modules/.bin/next build --webpack: success,43 static pages.
   - node --test tests/lifecycle/key-deadline-checkpoint.mjs:1 passed/0 failed/0 skipped; NEGATIVE unsafe-file evidence only.
   - git diff --check.

Durable logs alongside this report: deletion-projection-red.log, deletion-projection-green.log, deletion-cutoff-red.log, deletion-checkpoint-gates.log. Full DB suite NOT RUN: new cutoff test deliberately remains red, old frozen test unchanged. No skip/exclusion added to make full DB green. No Docker/image/remote CI/browser/independent QA execution.

Cutoff fixture limitation: it derives a near-current valid calendar deadline from the live PostgreSQL clock. Six-month subtraction/re-addition can be non-invertible on certain end-of-month dates; before promoting this regression to an evergreen acceptance suite, refine fixture clock design without relaxing the actual calendar invariant. Actual 2026-10-29 run reached the intended after-cutoff assertion (not a fixture/calendar failure). No universal clock-independence claim.

### Current status matrix

| Obligation | State |
| --- | --- |
| Compacted/detached DTO validators | IMPLEMENTED,25 focused tests PASS; not service integration |
| Legacy current-clock SQL cutoff | FAIL, real PostgreSQL counterexample retained |
| Frozen test versus025 clock contract | BLOCKED awaiting narrow lead disposition |
| Migration025 / schema / guarded compaction / shared repository API | NOT IMPLEMENTED; no checksum/API available |
| Pending gates, disable/revoke, bounded fenced batches, reconciliation, committed event/deadline/lost ACK | NOT IMPLEMENTED/NOT TESTED |
| Counterpart survival/resale/corrections/raw-private-chain cleanup/direct restricted ACL | NOT TESTED |
| Synthetic ciphertext and key-copy negative test | NON-SECURITY evidence only |
| External encryption/journal/key destruction/backup/restore | BLOCKED/NOT TESTED, unchanged |
| B8/release acceptance/publication/deployment | NOT ACCEPTED/NOT AUTHORIZED; none performed |

## Historical first checkpoint (superseded questions retained for traceability)

# B8 deletion — first contract compatibility checkpoint (NOT implementation completion)

Task: t_a2d9fb0f. Worktree: /opt/data/cardalog-team/implementation/worktrees/b8-deletion.
Branch: cardalog/b8-deletion. Starting SHA: e641c05d710b73c448e0cc6ef5aeb659a8874009.
The checkpoint commit is recorded on the task after this document is committed.

## Disposition

BLOCKED pending lead compatibility clarification. The approved option-A split/compaction is accepted and is not being reopened. No migration025, schema change, production behavior, key backend or placeholder recipe has been added. Do not release retention/integration/F3 from this checkpoint or treat it as B8 acceptance.

The closed DTO and read paths contain two seams not represented in b8-contract-r1's minimal projection fields/ownership allocation:

1. IMPLEMENTATION_CONTRACT.md:40 requires the existing authorized role DTO shape. CounterpartBusiness at line38 does not provide an accepted revision. Existing SellerReservationSchema at src/contracts/deals.ts:62–68 requires nonnull current_revision with revision_id, revision_no, quantity, agreed price, effective cost total, recorded/defaulted counts, cause and accepted_at. The required projection also needs listing_id/due_at/version; some can be derived or separately preserved, but an invented accepted revision is not acceptable. The specified compaction removes the original ReservationRevision chain. statusSeller/projectSellerReservation at src/server/deals/service.ts:531–538,563–579 still requires it. Please pin the compacted terminal DTO/mapping or explicitly authorize the additional independently-owned fields needed to preserve the shape. No full private-chain copy is proposed.
2. Preserving counterpart-authored messages while removing subject identity and obsolete listings needs a neutral detached conversation representation. Conversation has NOT NULL listing_id/buyer_id/seller_id FKs. MessagesService.conversation at src/server/messages/service.ts:34–37 inner-joins Listing; ThreadSchema and ThreadSummarySchema at src/contracts/social.ts:35–42 require both participant IDs and listing ID. Schema-only null/detach cannot preserve reads: it fails the DTO, and a removed Listing loses the thread through the inner join. TASK_PLAN.md:31 assigns B4 compatibility but does not allocate src/contracts/social.ts or src/server/messages/service.ts. Please allocate those narrow compatibility seams and pin the neutral deleted participant/listing representation, including read/ACK behavior. Do not solve this by deleting survivor-authored messages or keeping deleted identity in ordinary tables.

These are lead-level compatibility clarifications under the existing design, not a request to change the approved retention duration/security policy or reopen option A. Lead notified on t_e91dc8aa, comment453.

## Executable evidence

New diagnostic files (not acceptance tests):
- docs/b8/evidence/deletion-contract-probe.ts
- docs/b8/evidence/run-deletion-contract-probe.mjs
- docs/b8/evidence/deletion-contract-probe.log

From repository root:

    CARDALOG_DISPOSABLE_DB=1 node docs/b8/evidence/run-deletion-contract-probe.mjs

Actual exit0. Existing suite gate acquired, quiet window had no foreign heavy work. Actual disposable PostgreSQL server_version_num170006 installed all existing001–024 migrations. Migrator-only synthetic fixtures inspect the catalogue and exercise null detach attempts; they deliberately do NOT establish restricted-runtime admission/security correctness.

Observed:
- A minimal terminal business payload does not parse as SellerReservation: missing listing_id, due_at, version, current_revision.
- A detached thread and thread summary do not parse: null listing_id/seller_id rejected.
- PostgreSQL confirms all three Conversation parent columns nonnullable and FK-backed; each isolated UPDATE to NULL fails SQLSTATE23502.
- One synthetic survivor-authored message remains before any deletion. No deletion orchestration was exercised.

The diagnostic exits0 because it collected observations; those failures are NOT green deletion ACs. It is outside the test suites so it does not freeze missing deletion behavior as a desired invariant.

Other actual commands:
- node docs/b8/verify-prerequisites.mjs: exit0;24 historical migration byte identities and pinned prerequisite ancestry PASS. No025 exists.
- git diff --no-index pnpm-lock.yaml /opt/data/cardalog-team/implementation/worktrees/b8-sharing-export/pnpm-lock.yaml: exit0. Copied existing pinned node_modules into this worktree (not a shared generated-client/build symlink, no package/config/lock edit or infrastructure install).
- First eslint diagnostic check exit0; first tsc --noEmit exit2: diagnostic helper was too narrowly typed, plus local Prisma client not generated. Fixed only the diagnostic's generic type and generated the client.
- node_modules/.bin/prisma generate: exit0, Prisma7.10.1, local generated output only.
- node_modules/.bin/eslint docs/b8/evidence/deletion-contract-probe.ts --max-warnings 0: exit0.
- node_modules/.bin/tsc --noEmit: exit0 after the above correction.
- node --test tests/lifecycle/key-deadline-checkpoint.mjs: exit0;1 pass,0 fail,0 skip. Negative evidence: backup key still decrypts after active key unlink; irreversible destruction NOT proven.
- git diff --check: exit0.

The initial diagnostic executed successfully; the durable runner was rerun after the type correction, also exit0. No production behavior red-to-green claim. Full unit/database suites, worker typecheck, Next/image builds and independent QA were NOT RUN in this compatibility checkpoint.

## Status matrix

| Obligation | Actual state |
| --- | --- |
| Prerequisite001–024 byte audit | PASS, static audit only |
| Existing DTO/FK compatibility probe | EXECUTED, incompatible current representation recorded |
| Split/compaction025 and B4 compatibility | BLOCKED pending precise compatibility contract; NOT IMPLEMENTED |
| State machine, bounded batches, committed calendar deadline, finalization recovery | NOT IMPLEMENTED/NOT TESTED |
| Retention tables/repository API/body manifest/checksum handoff | NOT AVAILABLE; no placeholder025 |
| Real restricted-runtime deletion/security tests | NOT RUN |
| Probe synthetic data | NON-SECURITY diagnostic only; real PostgreSQL, not a fixture destruction authority |
| External envelope/journal/irreversible key destruction/backup/restore | BLOCKED/NOT TESTED, unchanged |
| B8, release, external publication, deployment | NOT ACCEPTED/NOT AUTHORIZED; none performed |

Resume in this same isolated worktree after the lead pins the two mappings and compatibility ownership. Preserve the diagnostic output; implement and run actual acceptance tests rather than treating the probe as deletion implementation evidence. No migration or exact repository method/table contract may be inferred from this checkpoint.
