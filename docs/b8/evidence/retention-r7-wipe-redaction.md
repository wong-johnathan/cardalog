# Retention R7 — unconditional denial despite plaintext cleanup failure

Task: t_0a25abeb. Assigned isolated worktree: b8-retention / cardalog/b8-retention.
Rejected input: 5e1dfea156fdc090d242879505d3beb2f08e5b95 (R6).
Implementation commits: df427bdc5e32eba414f0b6899f706556fae70b54 then f1052131fe20f31bd07ae7110b95c7467ab4d3d1. The latter is the verified source. Final handoff commit is documentation/evidence only; its exact SHA is recorded on the card, not recursively embedded here.

## Correction and ownership

RetentionService now uses a captured Uint8Array.prototype.fill intrinsic rather than calling backend-controlled bytes.fill. All best-effort wiping catches cleanup errors without inspecting or exposing them. The outer read boundary still classifies preflight failures as exactly RETENTION_AUTHORITY_UNAVAILABLE and failures after dependencies are ready as exactly RETAINED_READ_DENIED.

After open resolves, a try/finally records its completion clock before any potentially failing copy, then copies the returned typed-array bytes with native Uint8Array construction into wrapper-owned storage. The source view is best-effort overwritten in the finally on success, clock denial or copy failure. No backend instance fill, iterator or species is used for typed-array copying. The wrapper-owned native copy alone crosses later authority waits and returns on success; denial best-effort overwrites that copy. Backend-returned detached input fails copying inside the redaction boundary. Completion-clock persistence prevents a detached-copy failure at equality/later from losing the observed cutoff before same-instance rewind/retry.

The envelope interface comment explicitly documents transfer of the returned view for immediate copying/overwrite. The backend must not rely on retaining these returned bytes. There is no signature/schema/SQL/ACL change. Native copying isolates the wrapper/caller bytes from later source mutation; it cannot control other backend aliases, concurrency inside a backend, or copies the backend/runtime already retained.

Cryptographic erasure is NOT guaranteed in JavaScript. Detached buffers cannot be overwritten through the detached view; backing storage, GC/runtime copies, backend copies, shared-memory races, dumps and backups are not proven erased. Best-effort overwrite plus fixed-denial redaction is a software safeguard, NOT irreversible key destruction or production key-service proof.

## Test adequacy and development evidence

New tests/unit/b8-retention-plaintext.test.ts contains 17 regressions:

- Eight controlled-clock combinations: throwing Uint8Array subclass/native detached Uint8Array, equality/later cutoff, cutoff reached in open/post-open authority. Exact fixed denial and retry denial are asserted; open-completion cases also assert no second open after resetting verification and rewinding the same service's clock. Detached input may deny during copying before the second authority check; this is intentionally fail-closed, not a claim that it reached that check.
- Eight real-local-Date combinations: both explicitly fake evidence labels, both byte types, crossing actual cutoff in open or rejecting the second authority verification. No fake timers and no AuthorityOptions.now override. Each proves the open path was reached and fixed denial returned, with source zeroing where storage remains attached.
- One positive ownership case: returns a native independent view/buffer, source is overwritten before the next authority wait, and backend mutations during/after that wait do not alter returned bytes. Throwing subclass fill is bypassed.

All providers, labels, bytes and assertions are NON-SECURITY orchestration doubles, including those labelled EXTERNAL_VERIFIED. Real local time does not establish a trusted/non-rewindable external clock.

Preserved development logs:

- retention-r7-unit-red.log: suite-gated exit1; 17 new failures /35 existing passes. Subclass private error and native detached fill TypeError reproduced before production changes.
- retention-r7-unit-green.log: first correction 52/52 pass.
- retention-r7-gates-lint-diagnostic.log: initial candidate exit1 at lint (unused test argument warning only); fixed by explicitly consuming the argument.
- retention-r7-copy-clock-diagnostic.log: initial extra rewind assertion passed but second-call verification could mask the intended path; diagnostic only.
- retention-r7-copy-clock-red.log: resetting verifier before retry exposed two detached completion-clock regressions (50 pass/2 fail). Added pre-copy completion-clock observation; no test weakening.
- retention-r7-first-{gates,pg}.log: first source df427bd gates and 273 PG tests passed, superseded by the stronger completion-clock correction, not final acceptance.
- retention-r7-pg-transport-interrupted.log: combined static+PG terminal call exceeded transport's 420-second limit; process inspection showed it stopped before PG summary. Not a pass. Fresh PG-only run uses a tracked process and the same exclusive suite gate.

## Final verification commands

All test/build runs use the existing withSuiteGate exclusive lock and waitForQuietWindow; no foreign heavy work was reported. PostgreSQL uses existing withDisposablePostgres: new random-port loopback cluster, synthetic database, installed pinned embedded PostgreSQL 17.6 (170006), destroyed by harness finally. No external endpoint, install, HBA, credential or network configuration changes.

1. node docs/b8/evidence/run-retention-plaintext-unit.mjs
   Final log retention-r7-unit-final.log: exit0, 52 tests/4 files, zero failures/skips.
2. node docs/b8/evidence/run-deletion-candidate-gates.mjs
   Final log retention-r7-candidate-gates.log identifies source f1052131fe20f31bd07ae7110b95c7467ab4d3d1. All eight child gates exit0: Prisma generate; eslint . --max-warnings 0; tsc --noEmit; tsc -p tsconfig.worker.json; full vitest unit config; next build --webpack; unchanged node --test tests/lifecycle/key-deadline-checkpoint.mjs; git diff --check. Unit376/46 files, zero skips. Build44 static pages. Negative copied-key test1 passes by demonstrating unlink is UNSAFE, not proving destruction.
3. CARDALOG_DISPOSABLE_DB=1 node docs/b8/evidence/run-deletion-focused.mjs tests/db/lifecycle/deletion-*.test.ts tests/db/lifecycle/retention-*.test.ts tests/db/schema/*.test.ts tests/db/social/*.test.ts tests/db/transactions/closure-inventory.test.ts tests/db/transactions/function-body-drift.test.ts tests/db/transactions/subject-fence.test.ts
   Final log retention-r7-candidate-pg.log: exit0, 273 tests/46 files, zero failures/skips, real PostgreSQL170006. Machine-checked by audit-retention-r7.mjs and recorded in retention-r7-audit.json; interrupted/first-source logs are not final acceptance.
4. node --check docs/b8/evidence/audit-retention-r7.mjs
   node_modules/.bin/eslint docs/b8/evidence/audit-retention-r7.mjs docs/b8/evidence/run-retention-plaintext-unit.mjs tests/unit/b8-retention-plaintext.test.ts --max-warnings 0
5. node docs/b8/evidence/audit-retention-r7.mjs f1052131fe20f31bd07ae7110b95c7467ab4d3d1
   Checks exact source equality; source-only allowlist; accepted sole025/R2/R3/sequential ancestry; shared upstream equality; historical001–024 byte identity; exactly25 migrations; approved addendum/025/body/protected/archived delayed-Sync/negative-key hashes; executed final counts/quiet window/static gate results and original red evidence. JSON records exact log hashes.

## Status / unchanged blockers

IMPLEMENTED/TESTED: non-throwing denial cleanup, wrapper-owned copy, best-effort intrinsic overwrite, completion-clock persistence, fixed error classifications. Existing readiness/repository/current/verify/open redaction, same-instance rewind/no-open guards, revised G02 delayed-Sync SQL rules, R2 completed-restore/R3 two-journal and sequential projection coverage are preserved in the executed unit/affected PG gate.

NON-SECURITY: all fake key/envelope/journal providers, synthetic plaintext/encryption/assertions/labels and controlled clocks. Real PostgreSQL execution proves software behavior only.

BLOCKED/UNPROVEN: real authenticated external key/decrypt service, trusted clock, identity/network/ACL/cache/replica/restore proof, cryptographic usability and X01 irreversible destruction/worker-down/backup-copy resistance. Defaults remain UNAVAILABLE and restore sealed. Process-local watermark is not restart-safe trusted-clock proof.

DOWNSTREAM: independent exact-SHA review and explicit coordinator release of integration HOLD remain required BEFORE integration consumes this candidate. Full combined integration/QA/G04/G05/worker packaging/Docker/image/browser/load/remote exact-head CI remain downstream or not tested here. Existing rejected candidates/integration do not become accepted retroactively. No release/B8 acceptance, publication/push/PR, main write, merge, deployment, service installation or paid operation authorized/performed.
