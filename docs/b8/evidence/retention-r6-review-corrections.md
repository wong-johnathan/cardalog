# Retention R6 — bounded independent-review corrections

Task t_718224c3, devbackend, 2026-11-04 UTC. Workspace
/opt/data/cardalog-team/implementation/worktrees/b8-retention,
branch cardalog/b8-retention. Local implementation phase only.

## Authority, exact source and review disposition

Independent review deleg_5cb63a42 rejected R5 candidate
f52f93f8ac331493a47449155319f20617a266fe / source
42ebcc35a3cced9576ae5928d2d1b90e8477e2b7. This correction starts from
that preserved candidate, does not erase its rejection and does not consume
rejected integration87767c33. Latest coordinator comment explicitly reuses this
same card/worktree for complete-read error redaction and denied equality-clock
watermark preservation. Read engineering-team/ownership/capabilities, task graph,
contracts/B8.md, handoffs/B8.md, TASK_PLAN/IMPLEMENTATION_CONTRACT and the approved
G02_KEY_ACCESS_CUTOFF_ADDENDUM.md before changes.

Verified implementation source:
af0295ec7b576d4a43c324223ab27331c6f3e551.
Final documentation/log-only candidate SHA is recorded in the card handoff; exact
source equality is checked after that commit. Accepted sole025
3d25769bfc1d65d0c28d17aa7faf1cf18e5151dc remains an ancestor via explicit prior
merge947aa43cef57f5800388f3209d2ff986243c9886. No additional merge was needed.
R3 c8d4356c0fec63e8aefbe8f1533a47fee163d897 and sequential-minimum correction
d474e266d6a90bb9bf1bfe798b63bf2d4dc48b27 remain ancestors.

This is NOT independent acceptance. Existing integration t_7cca9506 stays on
coordinator HOLD until a fresh independent exact-SHA verdict and explicit release.
Root t_9ddc78e8 and independent QA remain downstream. No new card/edge, same-card
review lane or approval-gate action was created.

## Changes and regression coverage

Only five source/test files changed relative to rejected R5:

- src/server/lifecycle/retention.ts: the complete read boundary now catches
  readiness, repository read, initial/current deadline, clock and decrypt errors.
  A local dependenciesReady flag selects fixed RETENTION_AUTHORITY_UNAVAILABLE
  for preflight failures or RETAINED_READ_DENIED afterwards. It never copies a
  dependency message/cause/payload. Default unavailable resources still fail
  BEFORE SQL audit/read. Existing plaintext wiping on post-open denial remains.
- src/server/lifecycle/key-deadline.ts: optional internal-helper clock observer
  reports sampled start/completion time BEFORE deadline/rollback validation may
  deny. SubjectKeyDeadlineBackend and external provider interface are unchanged.
- RetentionService forwards those observations to its existing high-water mark
  before denial and samples again in finally after failed authority waits. Both
  initial and post-open validation use the same path. Equality observed by a
  failed validation cannot be lost before a rewound same-instance retry. This is
  process-local software guarding, not an authoritative/non-rewindable clock.
- tests/unit/b8-retention-key-access.test.ts: separate cases for all six failure
  sources (key readiness, envelope readiness, repository, current, verify, open)
  under both NON_SECURITY_TEST_DOUBLE and EXTERNAL_VERIFIED labels. BOTH labels
  are fake NON-SECURITY resources; these error tests use real local Date and no
  injected clock. Also covers equality during current/verify waits, a throwing
  authority wait, and a helper-observed equality immediately rewound before the
  final completion sample. Same-instance retries deny with no open/plaintext.
  The old invalid-clock assertion now requires redacted denial, not its internal
  INVALID_AUTHORITY_TIME reason.
- tests/unit/b8-retention-orchestration.test.ts: strengthens the default failure
  to exact fixed RETENTION_AUTHORITY_UNAVAILABLE while retaining no-repository-
  call assertion.
- tests/db/lifecycle/retention-orchestration.test.ts: failed verify intentionally
  exposes generic retained denial instead of INVALID_DEADLINE_ATTESTATION, with
  an ADDED open-not-called assertion. No raw ACL, audit, positive read, restore,
  journal, inventory, retry, fence or queue assertions were removed/weakened.

No migration/schema/shared SQL/provisioner/DTO/kernel/B4/route/config/package or
worker changes. Only owned retention surfaces and new evidence files are written.

## Actual execution and preserved diagnostics

All heavy runs used existing withSuiteGate and waitForQuietWindow. Each acquired
the exclusive shared suite lock and recorded foreign_work_seen=false. PostgreSQL
runs used the existing pinned disposable harness and actual server_version_num
170006 (17.6), isolated synthetic fixtures/restricted LOGINs, cleanup on exit.
No service/tool/dependency installation or credentials/network changes.

1. Before behavior change:

       node docs/b8/evidence/run-retention-key-unit.mjs

   Exit1, 18 pass / 6 fail / 0 skip, 3 files, retention-r6-unit-red.log.
   Reproduced raw readiness payload leakage, initial authority equality -> rewind
   -> synthetic plaintext admission, and failed-wait leakage. Initial error matrix
   grouped sources in a loop; expanded afterwards into independent per-source
   cases so final green exercises EVERY source rather than stopping at the first.
   Initial corrected green:34/34, retention-r6-unit-green.log.

2. Additional sampled-time regression + focused gates:

       node docs/b8/evidence/run-retention-key-unit.mjs
       CARDALOG_DISPOSABLE_DB=1 node docs/b8/evidence/run-deletion-focused.mjs tests/db/lifecycle/retention-cutoff-delivery.test.ts tests/db/lifecycle/retention-orchestration.test.ts tests/db/lifecycle/deletion-key-access-cutoff.test.ts

   Unit35/35 in3 files, exit0, zero skips; retention-r6-final-unit.log.
   Final focused PG31/31 in3 files, exit0, zero skips;
   retention-r6-focused-green-pg.log. Existing real DB cutoff/authority-envelope
   waits, delayed pre-authorized ciphertext, cursor guards and two-JOURNAL tests
   remain present and green.

   Preserved intermediate diagnostics, NOT hidden or reported green:
   retention-r6-focused-pg.log =29 pass/2 fail: unavailable preflight had become
   DENIED. Corrected implementation to fixed safe UNAVAILABLE classification,
   leaving those database assertions unchanged.
   retention-r6-final-focused-pg.log =30 pass/1 fail: old failed-verify assertion
   expected the internal reason INVALID_DEADLINE_ATTESTATION. Changed ONLY to
   required generic denial and added no-open proof. Unit successful intermediate
   runs are retained in retention-r6-final-focused-unit.log and final-unit.log.

3. Committed source af0295ec, then broad affected PostgreSQL:

       CARDALOG_DISPOSABLE_DB=1 node docs/b8/evidence/run-deletion-focused.mjs tests/db/lifecycle/deletion-*.test.ts tests/db/lifecycle/retention-*.test.ts tests/db/schema/*.test.ts tests/db/social/*.test.ts tests/db/transactions/closure-inventory.test.ts tests/db/transactions/function-body-drift.test.ts tests/db/transactions/subject-fence.test.ts

   Exit0, 273 pass / 46 files / 0 fail / 0 skip, PostgreSQL170006;
   gate293487ms, quiet/no foreign work. retention-r6-candidate-pg.log.
   Includes actual fresh install/upgrade, restricted LOGIN/raw ACL/body drift,
   current clock/cursor/lock wait/audit, participant minimum/sequential correction,
   restore suppression, raw retention, bounded purge, retries and two-JOURNAL
   interrupted recovery. This is the affected developer subset, NOT the full
   combined integration application DB/CI/browser/load gate.

4. Clean committed-source candidate gates:

       node docs/b8/evidence/run-deletion-candidate-gates.mjs

   Exit0, all eight child gates exit0: Prisma generate; eslint . --max-warnings0;
   tsc --noEmit; tsc -p tsconfig.worker.json; full unit359/45files, zero skips;
   next build --webpack (44 static pages); unchanged negative copied-key test1/1,
   zero skips; git diff --check. Gate116273ms, foreign_work_seen=false.
   retention-r6-candidate-gates.log. Negative key test actually decrypts using a
   copied synthetic AES key after unlink: an UNSAFE-candidate result, not erasure.

5. Evidence-only audit added after broad source gates:

       node --check docs/b8/evidence/audit-retention-r6.mjs
       node_modules/.bin/eslint docs/b8/evidence/audit-retention-r6.mjs --max-warnings 0
       node docs/b8/evidence/audit-retention-r6.mjs

   All exit0; retention-r6-audit.json records exact ancestry/source equality,
   five-file source whitelist, all shared upstream bytes unchanged,001-024 byte
   identity,25 total migrations/no026, negative-test/archive/addendum hashes,
   parsed final counts, zero skips, quiet windows and eight green child gates.
   Final documentation-only source comparison and clean status are also read back
   after final commit. Earlier Python -c task-context query was policy-denied,
   jq absent; a temporary context reader ran and was removed. No policy workaround,
   install or external operation was performed.

   Final staged all-file diff check exit2 is confined to original raw stdout:
   three Next progress CR/trailing-space lines in candidate-gates.log117-119
   and four Vitest Expected/Received marker lines in unit-red.log46/49/89/92.
   Raw logs are preserved, not rewritten for cosmetic success. Non-log staged
   diff check exit0; final clean working-tree diff/source equality is checked.

## Integrity hashes (unchanged, audit-executed)

025 migration:710eb814a55e153df202416caf40ffbd7a7d1b5938138e85c102d4ebda1adad0
025 body manifest:83d6a49ee7623f5e37a9d711d21514be5a1d1addf54a5d504b7500510e43de44
025 protected manifest:d9798fd1137b233fbf3ee80d65df1ea2ba22f7ff1cc637b63dfaa4192322c9b1
G02 addendum:33cc0d6f0b194e1960436c3cf2ea858636e9220510706a1169966d3b4289b3e4
Historical delayed-Sync archive:ac04b8e58159318bbdb198a18443e7f84ab7d61b0a0b0b5a4982cff3bc7985c5
Negative copied-key test:f14c1662f02c714dcd4873e1de086d325e994abb9a63b6bc9912a3e59d2f4c12

## G02 acceptance mapping — software vs missing infrastructure

All green SQL/software evidence below is freshly rerun in R6 logs. Fake clock,
assertions, envelope and bytes are explicitly NON-SECURITY. No row claims full
real key-service acceptance. Revised K04 is preserved; old first-wire-delivery
semantics are NOT reintroduced.

| ID | Executed software/database evidence | Unproven external obligation |
|---|---|---|
| K01 | Restricted pre-cutoff audited positive, raw/foreign denial, synthetic wrapper plaintext positive retained | Actual authenticated caller/purpose/service identity and cryptographic decrypt |
| K02 | Exact controlled microsecond <,=,> wrapper cases, DB-confirmed current-clock expiry | Real key/decrypt service clock/equality enforcement |
| K03 | Frozen transaction and lock waits, DB-cutoff authority/envelope waits; NEW denied current/verify equality observations persist across same-instance rewind/retry with zero open | External queue/release linearization, trusted non-rewindable clock and actual late-key denial |
| K04 | Separately named revised delayed-Sync test allows pre-authorized ciphertext01 only, new late reads/audits/key default deny; historical RED/archive preserved | Real ciphertext-only usability and authorized key authority end-to-end |
| K05 | Canonical new Execute/plan/reconnect/old-audit denials and fresh wrapper nonce/retry checks | Actual service/cache/replica/token alternate-path enforcement |
| K06 | Existing restricted LOGIN, member/SET ROLE, COPY/raw/internal grants, NOLOGIN and PUBLIC protections rerun unchanged | Absent deployed service credentials/network/ACL/restore/replica topology cannot be tested |
| K07 | NEW six-source redaction under both fake labels with no fixture clock; failed equality/wait watermark retained; stale/substitution/default/rollback cases remain green | Class watermark is local memory, not restart-safe/non-rewindable; local Date does not prove clock health or key authority |
| K08 | Unchanged copied-key AES negative demonstrates delivered material cannot be revoked; already delivered ciphertext persists | No real authority ciphertext-only proof; no previous plaintext/key revocation claimed |
| K09 |273 PG,359 unit, static/build and integrity gates; R2/R3/two-JOURNAL/restore/sequential/fence/queue coverage preserved | Full integrated exact-SHA gates, G04/G05 disposition, packaging/daemon/CI and independent QA downstream |
| X01 | Default launch/finalization/read/restore remains unavailable/sealed; no local key backend | BLOCKED human-authorized actual irreversible deadline service, workers-down destruction, copy/backup/version/restore resistance and independent verification |

## Handoff limits and status

IMPLEMENTED: bounded wrapper software corrections and real PostgreSQL regression
reruns. NON-SECURITY: all external-labelled doubles, assertions, fixture clocks
and envelope01/synthetic plaintext prove branching only. BLOCKED: real external
non-rewindable authority, authenticated key/decrypt service/identity/current clock,
cryptographic usability and X01. Defaults UNAVAILABLE; restore always sealed.

The watermark cannot survive restart or prove trusted time. It cannot establish
an external backend's internal decision after waits. No software catch/clock check
or buffer wipe destroys keys or revokes already delivered material. No local-file,
unlink/timer/date-only substitute or production fake encryption was introduced.
No real backup/object/journal expiry, <=1h cleanup SLA or runnable daemon proof.
No Docker/image/browser/load/remote CI/full combined application DB verification.
No dependency/service/credentials/HBA/network install/change, paid operation,
push, PR, main write, deployment or migration026. Original external P1/B8/F3/
release obligations remain blocked.

Developer completion is ONLY a new candidate handoff: independently review the
fresh exact candidate, then coordinator explicitly releases integration HOLD.
Lead merges accepted exact head and performs fresh combined gates; independent
QA follows. R5 f52f93f remains rejected, not retroactively accepted.
