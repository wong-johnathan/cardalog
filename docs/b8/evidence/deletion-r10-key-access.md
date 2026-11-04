# R10 — revised G02 sole025 software candidate (not key-authority acceptance)

Task t_a2d9fb0f; branch cardalog/b8-deletion; isolated workspace.
Diagnostic base bd18a0e21e3010bf8fec13e35c003e51687e1f8e.
Verified implementation/source d50649ad15814a1451a75e5758ad1f6e248448fd.
Final handoff commit is documentation/log-only; exact SHA is in the task transition.
Independent exact-SHA acceptance is REQUIRED before retention t_718224c3 resumes.
Retention remains triage; integration/root remain parent-gated. Developer completion
is not permission to merge, publish, deploy, release F3 or accept B8.

## Authority and narrow implementation

Read accepted g02-key-access-r1 and amended planning contracts/B8.md,
DATA_DESIGN.md, handoffs/B8.md. Verified addendum SHA256
33cc0d6f0b194e1960436c3cf2ea858636e9220510706a1169966d3b4289b3e4
and HASH_MANIFEST.json SHA256
7138314c710db7ac1f214a2981dd2d3e0092aed2cfe1d53df43a8d1f49825c9e.
The coordinator resume authorization cites independent acceptance deleg_9cb1f8cf.
Only the old first-delivery interpretation is superseded, not destruction policy.

New retained authorization/read decisions must deny at/after committed purge_at
using clock_timestamp(), including after waits. Buffered ciphertext authorized
before cutoff may arrive later. Prior audit/read/key_ref is NOT permission to
release a key or decrypt after cutoff. This lane contains no key/decrypt service.

Actual production change: migration025's private retention_cutoff_v1 now also
requires subject_deadline=evidence_deadline before admitting. Both audit and
read already invoke it after their lock/state work. NULL/mismatch/equality/expiry
fail closed. No signature, ACL, provisioner, table, field, index, DTO, state
machine or external authority implementation changes. SQL and repository comments
make ciphertext-only admission versus external key authorization explicit.

The mismatch case is defense against corrupt/restored trusted state. Ordinary
constraints already reject writing mismatched deadlines: the regression explicitly
uses migrator-only corruption, disables guard_admit and validate_retention_final
just for seeding, then restores both BEFORE the real restricted LOGIN attempt.
Runtime never gains a clock/trigger/DDL/DML override.

## Historical evidence preservation and revised active suite

Original tests/db/lifecycle/deletion-cutoff-boundary.test.ts moved BYTE-IDENTICALLY
to docs/b8/evidence/archive/deletion-cutoff-boundary.test.ts.txt. SHA256 remains
ac04b8e58159318bbdb198a18443e7f84ab7d61b0a0b0b5a4982cff3bc7985c5.
Its original zero-late-ciphertext assertion and historical R9 RED logs/verdicts
are unchanged. It is archived old-contract evidence, not a skipped active test,
not green and not silently inverted. The .txt suffix prevents execution under
the new contract or accidental TypeScript compilation of archival imports.

Separately named active tests/db/lifecycle/deletion-key-access-cutoff.test.ts
preserves all six other R9 tests/assertions, and adds revised K04 plus six tests
for mismatch, ACL, revoked capability, audit wait, exact equality and plan retry.
The actual canonical Parse/Bind/Describe/Execute sequence, unpaused parser/socket,
server ClientRead + function-internal relation-lock proof and zero rows/bytes
through the withheld-Sync interval are preserved. After independent server-clock
expiry, Sync returns exactly one five-field ciphertext/reference row (291 bytes),
no key/plaintext fields. Every subsequent canonical/new named/reconnected read
and new audit denies. Default backend current()/readiness() throw UNAVAILABLE.
This proves SQL/current-default behavior only, NOT real encrypted late-byte
usability or a successful external key-decision implementation.

## Commands and actual results

All PG executions: existing run-deletion-focused.mjs -> shared exclusive suite
lock -> verified quiet window (foreign_work_seen=false) -> disposable embedded
PostgreSQL17.6, server_version_num170006, real LOGIN NOSUPERUSER/NOBYPASSRLS/
NOINHERIT. No production database or installed/new service. Each test creates
isolated schemas/roles and cleans them up. No test skips or expected-failure mask.

1. CARDALOG_DISPOSABLE_DB=1 node docs/b8/evidence/run-deletion-focused.mjs
   tests/db/lifecycle/deletion-key-access-cutoff.test.ts
   tests/db/lifecycle/deletion-retention-sql.test.ts
   First exit1:17 pass/1 fail (18 total), log deletion-r10-red.log.
   This first failure was the seed constraint, NOT the functional regression.
   After restoring an explicit migrator-only corruption fixture, same command
   exit1:17 pass/1 fail/0 skip; deletion-r10-functional-red.log proves ciphertext
   actually returned under mismatched future deadlines rather than rejection.
   After predicate/body hash correction: exit0,21 pass (additional ACL/wait tests),
   deletion-r10-focused-green.log. Final added equality/plan coverage: exit0,
   23 pass/2 files/0 skip; deletion-r10-focused-final.log. Source bytes identical
   to subsequently committed d50649a; broad candidate below reruns all of them.

2. Clean source d50649ad15814a1451a75e5758ad1f6e248448fd:
   CARDALOG_DISPOSABLE_DB=1 node docs/b8/evidence/run-deletion-focused.mjs
   tests/db/lifecycle/deletion-*.test.ts
   tests/db/lifecycle/retention-characterization.test.ts
   tests/db/schema/*.test.ts tests/db/social/*.test.ts
   tests/db/transactions/closure-inventory.test.ts
   tests/db/transactions/function-body-drift.test.ts
   tests/db/transactions/subject-fence.test.ts
   Exit0:255 pass/44 files/0 fail/0 skip;273.04s Vitest,276716ms suite gate.
   Log deletion-r10-candidate-pg.log. Includes fresh install, seeded001–024→025
   upgrade, real restricted role provisioning/body validation, sequential minimum,
   survivor corrections/resale, pending/ordering/fences/faults/replay/cleanup,
   current-clock view/audit/read and closed-shape denials. This is the affected
   developer subset, NOT the full combined integration/retention suite.

3. node docs/b8/evidence/run-deletion-candidate-gates.mjs
   Exit0 at d50649a; exclusive lock/quiet window;110646ms. All child exits0:
   prisma generate; eslint . --max-warnings 0; tsc --noEmit;
   tsc -p tsconfig.worker.json; vitest run --config vitest.config.ts
   (324 pass/42 files/0 skip); next build --webpack (44 static pages);
   node --test tests/lifecycle/key-deadline-checkpoint.mjs (1 pass/0 skip,
   NEGATIVE proof that copied backup key still decrypts after unlink);
   git diff --check. Log deletion-r10-candidate-gates.log.

4. node docs/b8/evidence/audit-deletion-r10.mjs
   d50649ad15814a1451a75e5758ad1f6e248448fd
   Exit0; deletion-r10-audit.json. 24 historical migrations byte-identical,
   25 total/no026; sequential d474e266d6a90bb9bf1bfe798b63bf2d4dc48b27
   remains ancestor. Only one body-manifest entry changed. Protected-object
   manifest, provisioning/ACL/signature contract and packages unchanged.
   Final documentation commit's source equality checked again separately.

Incidental tooling outcomes: inline Python context query was denied before
execution; used a short removed script instead (no runtime policy change).
Initial git add included old already-moved path and exited128 without committing;
correct explicit-path staging committed successfully. Parent contract e641c05 is
an ancestor; sharing tests-only head9fa9055 is not (ancestry check exit1), as
expected from supplied diagnostic base. No new merge was performed; integration
must still explicitly combine accepted exact sharing/retention heads.

## G02-K01–K09 mapping and limits

All names below are exact test names (or file families for retained K09).
Green SQL does NOT mean the complete cross-authority requirement is satisfied.

| ID | Executed evidence | Scope still requiring retention/external proof |
|---|---|---|
| K01 | deletion-retention-sql: `retained read is subject-authorized, audited, scalar and current-clock gated; no raw read/DML`; revised K04 exact five-field positive; K07 foreign/revoked negative | Actual encryption + authorized synthetic decrypt, authenticated privacy/reconciliation caller mapping and real key service unavailable |
| K02 | `G02-K02 exact microsecond equality denies in an isolated controlled-clock copy of the installed predicate`; existing `exact runtime cutoff predicate is strict at both microsecond deadlines and not frozen by a long transaction` | Equality copy changes only clock source in installed body, not a runtime override. Real DB independently checks expiry. Real key/decrypt clock/equality NOT TESTED |
| K03 | `canonical standalone read remains audited and current-clock gated inside a long transaction`; `canonical read waiting on a subject lock rechecks cutoff after the wait`; `G02-K03 new audit waiting across cutoff fails without adding committed authorization` | Key/decrypt queue/authority waits, replay token behavior at real service NOT TESTED |
| K04 | `G02-K04 revised boundary permits pre-authorized delayed Sync ciphertext, never a new expired read or key decision`; archived original/hash/raw RED unchanged | `01`/NON_SECURITY_TEST_DOUBLE is NOT encryption. Only actual default UNAVAILABLE backend call tested; real synthetic crypto/authority end-to-end usability BLOCKED |
| K05 | `G02-K05 named plan reuse and queued retries after cutoff cannot reuse the old audit`; K04 subsequent unnamed/new named/pool reconnect/audit denials | Driver queues are not claimed to be native PG pipeline mode; real key authority retry/late-release tests remain missing |
| K06 | `G02-K06 actual runtime LOGIN has no inherited/SET ROLE, COPY, internal or key/decrypt bypass`; all deletionInternals EXECUTE privileges false; NOLOGIN owner/PUBLIC/role attributes; SELECT/COPY denials | Proves the actual disposable runtime LOGIN and no reachable member/SET role, not unprovisioned production/service/replica/restore/network ACLs. No SQL decrypt/key function exists. Real service separation/credentials not supplied |
| K07 | `G02-K07 mismatched trusted deadlines deny both new audit and replayed read before either cutoff`; `G02-K07 old audit cannot substitute subject/evidence or recover a revoked subject capability`; K04 reused request denied; default backend UNAVAILABLE | Non-rewindable authority, stale key cache/clock-health, restored key path and authenticated service identity still retention/X01 |
| K08 | Existing negative key-deadline-checkpoint.mjs actually decrypts copied synthetic AES key after unlink; documents pre-delivered-key nonrevocation exclusion | NOT a key backend/destruction proof. Ciphertext-only usable encryption and every supported post-cutoff decrypt API need real authorized key authority; BLOCKED |
| K09 | candidate-pg255 + unit324 + static/build; unchanged stronger cursor/CTE/aggregation/SQL PREPARE denials; sequential/cost/correction/bounds/cleanup/fence and fresh/upgrade tests | Fresh combined retention/integration/independent QA, all deployed role/replica/restore paths remain downstream |
| X01 | No new external execution. Default remains UNAVAILABLE/fail-closed | BLOCKED: real non-rewindable exact-deadline destruction even workers down, key-copy/backup/restore resistance, current key/journal before unseal, real payload/backup expiry |

## Old/new SHA256 and interface handoff

migration025:
 old 6a003a18a61de00f301bed2a2610a5da001ba3dea0750d676819a0fc66278bfe
 new 710eb814a55e153df202416caf40ffbd7a7d1b5938138e85c102d4ebda1adad0
function-body-contract-025.json:
 old bd81fb51414c0451055038346fb20247ff9073d87a63a4ec74a88d8b42b1056f
 new 83d6a49ee7623f5e37a9d711d21514be5a1d1addf54a5d504b7500510e43de44
protected-objects-025.json unchanged:
 d9798fd1137b233fbf3ee80d65df1ea2ba22f7ff1cc637b63dfaa4192322c9b1
retention_cutoff_v1 normalized body:
 old 909adf5b9bc6fa72f5e6c29a7bc66ef232f3e42acd26d9dea6a720bc0ef7a926
 new f084bb21c52743a765e2c5eddabd97c86bad8a681e25187e88e346d1ecfbf6b8

No SQL/typed signatures changed: private retention_cutoff_v1(timestamptz,
timestamptz); restricted retention_audit_v1(uuid,uuid,uuid);
canonical `SELECT retention_read_v1($1::uuid,$2::uuid,$3::uuid) result`;
PgRetentionRepository.readCiphertext and RetainedCiphertext five-field shape.
Provisioned registered subject capability + independently committed LOGIN-bound
audit remain required. SQL exact shape rejects caller comments/composition/
held and nonheld cursors/SQL PREPARE, not substring matching. Raw staging/final
compartment, audit tables and internal executor remain unavailable to LOGIN.

hotspot: prisma/migrations/202610290025_deletion_compaction/migration.sql and
prisma/function-body-contract-025.json — shared sole025 ownership; retention
must consume an independently accepted exact candidate, never author parallel
SQL or baseline an observed drift. Protected-object/provisioner changes were
unnecessary and therefore deliberately not made.

No push, PR, main write, CI/dependency/infrastructure/credential/HBA/network change,
installation, service deployment, spending, F3 work, external encryption/destruction,
Docker/browser/load/daemon/SLA or production-readiness verification/claim. Original
B8/release gate remains blocked. Rejected7b6bd34 and prior87767c33 remain rejected;
this is a fresh revised-contract software candidate, not retrospective acceptance.
