# Retention R5 — revised G02 software candidate, not key-service acceptance

Task t_718224c3; developer devbackend; 2026-11-04 UTC.
Workspace /opt/data/cardalog-team/implementation/worktrees/b8-retention;
branch cardalog/b8-retention. Local commits only; no push/PR/main/deployment.

## Exact authority and provenance

Coordinator comment on this card explicitly released the HOLD following independent
review deleg_0864022d ACCEPT_FOR_RETENTION_REBASE for sole025 exact
3d25769bfc1d65d0c28d17aa7faf1cf18e5151dc / source
d50649ad15814a1451a75e5758ad1f6e248448fd. Read that recorded decision before work.
Consumed g02-key-access-r1 at
/opt/data/cardalog-team/workspace/b8/G02_KEY_ACCESS_CUTOFF_ADDENDUM.md,
SHA256 33cc0d6f0b194e1960436c3cf2ea858636e9220510706a1169966d3b4289b3e4.
Johnathan's revised boundary is new authorization/key access at committed purge_at,
not first network delivery of previously authorized ciphertext. No destruction,
restore/backup, key-service or release requirement was waived.

Started clean at diagnostic91c3a1356768705159cd18a22f61881eed80d383, retaining
original failing held-cursor regression and its raw logs. Explicit command:

    git merge --no-ff 3d25769bfc1d65d0c28d17aa7faf1cf18e5151dc -m "merge: accepted revised G02 sole025 key-access boundary"

Exit0; merge947aa43cef57f5800388f3209d2ff986243c9886. This merges the accepted
candidate's lineage, not a request to accept historical rejected ancestors.
R3 c8d4356c0fec63e8aefbe8f1533a47fee163d897 and sequential-minimum correction
d474e266d6a90bb9bf1bfe798b63bf2d4dc48b27 remain ancestors.
Verified clean implementation/source commit:
42ebcc35a3cced9576ae5928d2d1b90e8477e2b7.
Final report/log-only candidate SHA is recorded on the card, with source equality
checked there. No root handoff or other worktree was modified.

## Implemented software changes, within retention ownership

- requireCurrentDeadline now checks strict current time before requesting a fresh
  challenge and after authentication; equality/expiry and clock rollback deny.
  Test clock injection requires BOTH explicit NON_SECURITY_TEST_DOUBLE and
  allowNonSecurity. An externally labelled dependency cannot take a fixture clock.
  SubjectKeyDeadlineBackend's signature/default remain unchanged.
- RetentionService snapshots and freezes the five trusted SQL fields before waits,
  binds subject/evidence/key/deadline, and checks current clock before/after key
  and envelope waits. A per-instance high-water mark detects observed backwards
  clock movement, including after a denied decrypt completion. Retries obtain new
  SQL audits and nonce-bound authority challenges, not recovered permissions.
- Envelope exceptions expose generic RETAINED_READ_DENIED; returned synthetic
  plaintext is wiped best-effort on late/failed validation. This does NOT revoke
  material an external service already decrypted/released or a prior caller kept.
- Retention cutoff tests consume the accepted canonical shared SQL. Held cursor
  COMMIT now must fail before spooling and subsequent FETCH must find no cursor;
  non-held late evaluation, canonical pre-cutoff positive, frozen transaction and
  real subject-lock wait negatives remain. Original RED held test is preserved in
  git73f85a0 / diagnostic91c3a13 and retention-r4-cutoff-functional.log, NOT labelled
  unchanged green. Upstream original delayed-Sync test/archive/hash/raw RED also
  remains byte-identical; the separately named revised test admits ciphertext only.
- Added real restricted-LOGIN orchestration tests where an audited read crosses a
  DB-confirmed cutoff during a fake authority or envelope wait; wrapper/retry deny,
  audit remains committed, no new open on authority delay, late returned bytes wipe.
- Existing R2/R3 restore/journal/inventory/queue behavior is unchanged and rerun.
  No retention-authored prisma/schema/shared SQL/DTO/provisioner/kernel/B4 change.

## Actual executed verification

Every heavy invocation acquired the existing exclusive suite lock and verified a
quiet window; foreign_work_seen=false. Actual disposable PostgreSQL170006 was
started by the existing pinned harness; synthetic isolated schemas/roles were
created and cleaned up. No installed service or live DB credentials were used.

1. New unit RED before behavior change:

    node docs/b8/evidence/run-retention-key-unit.mjs

   Exit1:12 pass/4 fail/0 skips in3 files. Raw log
   retention-r5-key-unit-red.log proves rollback admitted bytes, external-labelled
   clock override admitted, mutable binding changed authorization, backend error
   payload escaped. First correction15pass/1fail was error-precedence compatibility
   (UNAVAILABLE versus INVALID_AUTHORITY_CLOCK); diagnostic preserved separately.
   Availability check restored before clock-injection check, not a weakened test.
   Initial green16/16 retained in retention-r5-key-unit-green.log.
   Additional replay test RED18pass/1fail proved a cutoff observed during open was
   not retained before denial; fixed by recording the watermark before expiry
   denial. Final focused19pass/3files/0skip, exit0:
   retention-r5-final-focused-unit.log. No discarded failing evidence.

2. Focused PostgreSQL command:

    CARDALOG_DISPOSABLE_DB=1 node docs/b8/evidence/run-deletion-focused.mjs tests/db/lifecycle/retention-cutoff-delivery.test.ts tests/db/lifecycle/retention-orchestration.test.ts tests/db/lifecycle/deletion-key-access-cutoff.test.ts

   Initial29/29; after adding wait-crossing cases final31/31 in3 files, exit0,
   zero skips. Logs retention-r5-focused-pg.log and
   retention-r5-final-focused-pg.log. Revised delayed Sync: zero rows/zero socket
   bytes before Sync,1 row/291 bytes afterwards, ciphertext01 only; next new SQL
   read/audit and default authority deny. NON-SECURITY envelope, not encryption.

3. Broad clean-source candidate command at42ebcc35:

    CARDALOG_DISPOSABLE_DB=1 node docs/b8/evidence/run-deletion-focused.mjs tests/db/lifecycle/deletion-*.test.ts tests/db/lifecycle/retention-*.test.ts tests/db/schema/*.test.ts tests/db/social/*.test.ts tests/db/transactions/closure-inventory.test.ts tests/db/transactions/function-body-drift.test.ts tests/db/transactions/subject-fence.test.ts

   Exit0:273 pass/46 files/0 fail/0 skip. Gate313310ms, PostgreSQL170006,
   foreign_work_seen=false. Log retention-r5-candidate-pg.log. Includes fresh
   install and representative upgrade, restricted ACL/body/drift, sequential
   participant minimum and corrections, survivor resale, bounded replay/fences,
   calendar/lostACK, raw retention, purge, queue retries and two-JOURNAL recovery.
   Affected developer subset, NOT full combined integration DB/browser/load gate.

4. Broad clean-source static/unit/build/negative command:

    node docs/b8/evidence/run-deletion-candidate-gates.mjs

   Exit0; eight child gates each exit0: prisma generate, eslint . --max-warnings0,
   tsc --noEmit, tsc -p tsconfig.worker.json, full vitest unit343/45files/0skips,
   next build --webpack (44 static pages), unchanged negative filesystem test
   1pass/0fail/0skip, git diff --check. Gate124500ms; quiet/no foreign work.
   Log retention-r5-candidate-gates.log. Negative test actually decrypted copied
   synthetic AES key after active-file unlink: UNSAFE, not key destruction proof.

5. node docs/b8/evidence/audit-retention-r5.mjs

   Exit0; retention-r5-audit.json. Exact accepted ancestry; all prisma and shared
   upstream surfaces unchanged;001–024 byte-identical to contract;25 total/no026;
   archived old test and negative copied-key hash identity; verified source-tree
   equality and parsed counts/quiet windows/eight exit0 children. Final docs-only
   candidate also receives source-equality/clean-status check. Initial inline
   Python -c context query was tool-policy denied, jq unavailable; a short local
   context reader ran and was deleted. No runtime policy/install workaround.
   Final staged diff --check exited2 solely on three original Next progress-log
   whitespace/CR lines in retention-r5-candidate-gates.log116–118. Raw stdout is
   deliberately preserved, not rewritten for a cosmetic pass. Non-log staged
   diff and final clean working-tree/source comparisons are checked separately.

## G02-K01–K09 / X01 evidence matrix

All references below executed in this candidate's logs. Unit and envelope/key
fixtures are explicitly NON-SECURITY. No row means complete external acceptance.

| ID | Executed software evidence | Missing external/service proof |
|---|---|---|
| K01 | restricted scalar pre-cutoff positive + committed LOGIN audit/raw/foreign denial; `G02-K01/K02/K07 pre-cutoff positive, equality and later replay deny without new decrypt`; higher-level read returns synthetic9 | Real authenticated privacy/reconciliation caller, synthetic cryptographic decrypt, narrowly authenticated real service/key identity unavailable |
| K02 | strict microsecond before/equal/after controlled-clock key wrapper; real DB expiry; upstream installed-predicate isolated equality copy | Real key/decrypt clock/equality NOT TESTED; no runtime DB clock override |
| K03 | frozen now/current clock, lock waits, audit-before/read-after and real DB cutoff during authority/envelope waits; `G02-K03 authority verification crossing cutoff cannot start decrypt; retry uses a fresh challenge` | Internal key-service queue/release/decrypt linearization and trusted non-rewindable clock not supplied; post-open wipe cannot prove absence of internal late decryption |
| K04 | separately named `G02-K04 revised boundary permits pre-authorized delayed Sync ciphertext, never a new expired read or key decision`; raw prior RED/archive preserved; new late read/audit denies; default key backend denies; cached-cipher equality wrapper denies | Ciphertext01 is synthetic, NOT encryption; real cipher-only late-byte usability/key authority end-to-end BLOCKED |
| K05 | named extended plan reuse, queued retries/reconnect/old audit denial in upstream suite; repeated RetentionService calls get new audit/challenges, equality/late retry no open | No native PG pipeline or external key-service token/cache/API proof beyond supported driver queues; no reusable key token exists here |
| K06 | actual restricted LOGIN effective memberships/SET ROLE/COPY/raw views/internal EXECUTE denied; NOLOGIN owner/PUBLIC/attribute checks; source inspection: only RetentionService calls envelope.open; no raw unwrap/key-fetch/cache/alternate HTTP decrypt implementation exists | No deployed service/network/credential identity, replica/restored topology, or real authority ACL to test; absence is not infrastructure proof |
| K07 | trusted subject/evidence/deadline SQL mismatches; stale nonce/key_ref/signature/time/status negatives; immutable row snapshot; clock outage/rollback + retry watermark; external-labelled fixture clock rejects; default fail-sealed | Class watermark is in-memory only, not non-rewindable or restart-safe; local Date is not trusted-clock health proof; no real stale-key/replica/restore/authority attack exercise |
| K08 | unchanged copied-key AES negative test confirms delivered key material cannot be revoked; SQL test retains already delivered ciphertext after cutoff | No real authority ciphertext-only proof; no delivered-plaintext/key revocation claim; synthetic bytes and zeroing cannot prove destruction |
| K09 |273 PG/343unit/static/build; fresh/upgrade/body/ACL/shape/held and nonheld cursor/CTE/PREPARE guards; sequential minimum/correction/fence/cleanup/restore/inventory regressions | Full exact integrated candidate/combined app DB, G04/G05, packaging/daemon/CI parity and independent QA remain downstream |
| X01 | defaults UNAVAILABLE; default finalization/launch/read/restore fail closed in unit + real PG orchestration | BLOCKED real human-authorized non-rewindable exact-deadline authority, workers-down destruction, copy/backup/version/restore resistance, current journal/key import and fail-sealed network/unseal proof |

## Limits and required handoff

There is NO compliant real key/decrypt backend in this repository. The existing
SubjectKeyDeadlineBackend returns authenticated-state assertions, not key material;
RetentionEnvelopeBackend.open is an unavailable external integration contract, not
an implemented service boundary. No caller authentication, network ACL or service
credential enforcement can be fabricated from these interfaces. Local guards and
fake attestations do not establish that external open/key release independently
rechecks committed state, trusted current time and caller/purpose after its waits.
No key material/plaintext API, local-file backend, timer substitute, new wire API,
service deployment, credential/HBA/network change or paid provider was added.
All real default resources remain UNAVAILABLE; test doubles cannot pass launch.
RestoreService still always returns sealed:true with no traffic-unseal API.

The per-instance clock watermark cannot detect rollback before process start or
survive restart. A local Date check is not authoritative clock health, irreversible
key expiry or backup resistance. Freezing/copying fields only prevents in-process
binding mutation; committed SQL/lifecycle and an actual authenticated key service
remain the required authorities. Wiping returned buffers is best effort, not memory
forensics or revocation. Previously delivered plaintext/key material remains usable.

Runnable worker daemon/hourly<=1h cleanup SLA, actual backup/object/journal expiry,
Docker/image/browser/remote exact-head CI/full combined application DB are NOT
TESTED/NOT ESTABLISHED here. Existing integration task owns their disposition.
Original t_ea0c16a0/B8/release remain BLOCKED. No F3 release is authorized.

Developer phase only: independent exact-SHA retention review REQUIRED before
integration may resume. Existing t_7cca9506 HOLD needs explicit coordinator release
following that review; completion of this developer slice is NOT that release.
Then lead explicitly merges accepted exact commits and runs combined gates before
independent QA t_bcf7ecbc. No new graph/card or self-delegation was created.
