# RUN1095 / R9 — G02 protocol first-delivery correction BLOCKED

Task t_a2d9fb0f; isolated cardalog/b8-deletion worktree.
Base: 7b6bd34b5a52cfb49a214a81c79f4f7835b54244 (independent CHANGES_REQUIRED).
Final verified source: d70f128730a386abf384acec6e8cdd4b315cec69.
Intermediate test source: e044a6d54a6955e8aecb4df88834e89ad172ed08.
Final documentation-only checkpoint SHA is recorded in the task comment.

NOT a corrected/accepted candidate. No red-to-green result exists. G02 remains
failed; no retention merge, integration, QA, publication or B8/release claim.

## Preserved executable regression

Only changed test: tests/db/lifecycle/deletion-cutoff-boundary.test.ts.
Existing six boundary tests/assertions remain; seventh test adds the canonical
extended-protocol attack reported by independent review deleg_65f03716.

Real disposable PostgreSQL17.6 / server_version_num170006; real synthetic restricted
LOGIN (NOSUPERUSER, NOBYPASSRLS, NOINHERIT), not SET ROLE or mocked SQL. Existing
synthetic envelope is NON-SECURITY. Audit is committed via the existing recipe.
The existing migrator-only one-second deadline fixture is used unchanged.

Using the installed pg driver's actual authentication, serializer, parser and
query handlers, override only Query.submit to send:

    Parse: SELECT retention_read_v1($1::uuid,$2::uuid,$3::uuid) result
    Bind: same three bound UUID parameters as the sanctioned repository
    Describe: unnamed portal
    Execute: unnamed portal, unlimited rows
    [withhold both Flush and Sync]

The independent migrator observes ClientRead, the exact canonical query and a
function-internal RetainedEvidence relation lock, before the cutoff. Parse alone
does not acquire that function-internal lock. This establishes that execution
reached the evidence read and the backend returned to waiting for more protocol
input. PostgreSQL reports state=active until Sync here, NOT idle in transaction.
The test asserts zero parsed rows AND zero incoming socket bytes at this point,
then again after server-clock-confirmed expiry and immediately before Sync.
The client never pauses its socket or parser; this is not delayed application
consumption of bytes already delivered. Sync is then sent for the first time.

Final focused and broad executions both returned:

    completedBeforeCutoff = true
    rowsBeforeSync = 0
    socketBytesBeforeSync = 0
    rowsAfterSync = 1
    socketBytesAfterSync = 291
    error = null
    ciphertext = '01'

The test requires zero post-cutoff rows and RETAINED_READ_DENIED. It remains RED,
not skipped, waived, narrowed or inverted into a passing expected-leak test.
No materialization/evaluation is relabelled as first delivery.

## Why no bounded SQL-only fix is claimed

At entry/evaluation, this request is indistinguishable to the authorized function
from the currently supported successful extended-protocol call: identical SQL,
parameters, role, audit, subject locks, phase and pre-cutoff current clock. The
attacker chooses to delay its next Flush/Sync AFTER the function has returned.
Another clock check before RETURN cannot observe or constrain that future choice.
The function no longer executes when the protocol layer later flushes DataRow.

First-party source inspected (retrieved during this run):
- https://www.postgresql.org/docs/17/protocol-flow.html section53.2.3 explicitly
  specifies output buffering without Flush and that Flush delivers pending data.
- https://raw.githubusercontent.com/postgres/postgres/REL_17_6/src/backend/tcop/postgres.c
  exec_execute_message disables statement timeout at completed Execute (source
  around2304); main loop handles Flush with pq_flush and Sync with
  finish_xact_command/send_ready_for_query (around4955–4966). Neither operation
  re-enters retention_read_v1. These references explain the actual regression;
  they are not substituted for executable evidence.

Rejected non-fixes (no production experiment represented as a passing repair):
- Mandatory immediate Sync/Flush in PgRetentionRepository is cooperative client
  behavior, not a server-enforced boundary against the same authorized LOGIN.
- Query text, named plans, GUCs, client flags, regex/substring admission or extra
  evaluation-time checks cannot distinguish the future withholding decision.
- SQL wrappers/cursor rejection solves the earlier stored-result paths but not
  this exact admitted statement; existing R8 denials stay in place.
- Statement/idle/transaction timeout is not a demonstrated buffer-discard guard;
  statement timeout ends after Execute. Merely making the call eventually error,
  or checking at COMMIT, does not establish that a previously buffered DataRow
  cannot precede that error on the wire. No timeout/kill-SLA guarantee is claimed.
- Revoking/denying all reads would eliminate the required supported pre-cutoff
  positive path, not deliver the requested bounded functional correction.
- A trusted protocol mediator or PostgreSQL transport-level extension would be
  a different execution/trust boundary. It needs a concrete lead/CTO-approved
  design, explicit ownership/scope and actual buffer/deadline tests, not an
  invented dependency, installed service, implicit trust change or date-check
  substitute. No such implementation is supplied by the existing SQL seam.

Required decision: lead/CTO must supply/approve a concrete server-enforced
protocol boundary and authorize its implementation surface, while preserving
this exact direct restricted-LOGIN counterexample as a negative test. In
particular, specify how direct evidence-capable LOGIN access is prevented or how
the server's pending output is checked/discarded before first emission, and how
supported pre-cutoff positives remain usable. This is a request for an enforceable
design, NOT a requirement waiver or a claim that all possible designs are
impossible. I cannot truthfully implement/verify that with the existing directly
callable PL/pgSQL scalar SELECT and approved unchanged server/dependency surface.

## Actual verification / exact-source distinction

All PG and static/build runs used existing exclusive suite gate/quiet window,
foreign_work_seen=false. Final d70f128 commands:

1. CARDALOG_DISPOSABLE_DB=1 node docs/b8/evidence/run-deletion-focused.mjs
   tests/db/lifecycle/deletion-cutoff-boundary.test.ts
   tests/db/lifecycle/deletion-retention-sql.test.ts
   Exit1:16 passed,1 failed,0 skipped,2 files. Log focused-final-red.
2. CARDALOG_DISPOSABLE_DB=1 node docs/b8/evidence/run-deletion-focused.mjs
   tests/db/lifecycle/deletion-*.test.ts
   tests/db/lifecycle/retention-characterization.test.ts
   tests/db/schema/*.test.ts tests/db/social/*.test.ts
   tests/db/transactions/closure-inventory.test.ts
   tests/db/transactions/function-body-drift.test.ts
   tests/db/transactions/subject-fence.test.ts
   Exit1:248 passed,1 failed,0 skipped,44 files;267728ms. Log broad-final-red.
   Only failure is the new protocol regression. Existing sequential-participant
   minimum/corrections, shared SQL, ACL/body, fresh/upgrade, fences/cleanup and
   current-clock tests pass. This is NOT full combined integration.
3. node docs/b8/evidence/run-deletion-candidate-gates.mjs
   Exit0 on d70f128: historical checksum audit, Prisma generation, repository
   eslint, app/worker typechecks,324 unit tests/42 files/0 skips, Next build
   (44 static pages), unchanged negative file-key test1/1 and diff check.
   Gate101261ms. Log final-source-gates. Green non-PG gates do NOT accept G02.
4. node docs/b8/evidence/audit-deletion-r9.mjs
   Exit0. Audit JSON verifies24 historical migrations byte-identical,25 total,
   accepted sequential d474e266 ancestry, unchanged production/schema/package
   tree and final/source equality for src/app/prisma/tests/scripts/manifests.

Preserved diagnostics:
- First attempt protocol-red log:16 pass/1 fail, but failure was the harness's
  incorrect idle-in-transaction expectation (actual active/ClientRead). That is
  NOT the functional red. Corrected server-state/lock proof produced functional
  red without changing the security expectation.
- First standalone tsc exit2 from legacy @types/pg ExecuteConfig.rows:string
  versus runtime numeric zero. Omit optional limit (serializer defaults to0);
  final full app/worker typechecks pass. No package/type-definition edits.
- Functional-red and initial broad-red/source-gates logs precede d70f128's
  stronger second zero-bytes assertion; do not substitute them for final logs.
- Context extraction Python -c was denied before execution; scratch script used.

## Preservation / hashes / limits

No production, SQL, ACL, schema, provisioner, shared API, migration history,
retention-owned tests, dependencies or configs changed. Sequential correction
at d474e266d6a90bb9bf1bfe798b63bf2d4dc48b27 remains an ancestor unchanged.
Old and current hashes are identical to base7b6bd34:

    migration025 6a003a18a61de00f301bed2a2610a5da001ba3dea0750d676819a0fc66278bfe
    body025      bd81fb51414c0451055038346fb20247ff9073d87a63a4ec74a88d8b42b1056f
    protected025 d9798fd1137b233fbf3ee80d65df1ea2ba22f7ff1cc637b63dfaa4192322c9b1

No external encryption/irreversible destruction, backup resistance, worker-down
expiry, physical cleanup SLA, deployment, Docker/image/browser/load or remote CI
proof. No installation, spending, credential change, main/remote write, push,
PR, retention merge or human approval. Default authority remains UNAVAILABLE.
This is a clean reproducible failing checkpoint and a named design blocker,
NOT implementation completion or independent acceptance.
