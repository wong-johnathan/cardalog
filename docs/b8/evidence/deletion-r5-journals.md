# B8 deletion r5 — multiple-journal retirement and shared025 compatibility

Task: cardalog/t_a2d9fb0f. Branch/worktree: cardalog/b8-deletion at /opt/data/cardalog-team/implementation/worktrees/b8-deletion.
Base: 6da234d79458491ca42e4cdc9157f4e316e2022c.
Verified clean implementation: 512afc349db7f97d299a4c49e07c3f4c152be4c1. The subsequent handoff commit adds only this document and captured logs; its exact SHA is recorded on the card. No B8/release or external-erasure acceptance.

## Bounded correction

The restricted-LOGIN regression reproduced JOURNAL_RETIREMENT_BLOCKED after the first of two expired PRESENT journals retired in its own committed transaction. The existing recipe deleted RetentionInventorySeal on every observation, but the next journal retirement required that seal.

retention_observe_inventory_v1(uuid,bigint,boolean) still requires the same registered command, READ COMMITTED isolation, subject lock, exact current fence, nonterminal row, expired journal, existing complete-inventory seal, and deleted/observed pre-purge BACKUP/OBJECT_VERSION rows. Its terminal JOURNAL transition now invalidates the old seal, exits its private context, and calls the existing retention_reconcile_inventory_v1 over the same complete bounded inventory while retaining the subject row lock. This recomputes the exact digest and revalidates all statuses atomically. Any failure rolls back both observation and seal. Registration and other observations still invalidate the seal; an UNKNOWN item, missing/duplicate/extraneous manifest, unexpired journal, absent seal or nondeleted pre-purge backup/object is not granted new authority. No SQL signature, runtime ACL, typed repository, schema or ordinary guard changed.

The new PostgreSQL test covers one deleted backup and two expired journals, initial UNKNOWN rejection, missing/duplicate/extraneous manifest rejection, absent-seal retirement rejection, committed first retirement, exact refreshed digest/count, terminal stale-fence rejection, second-retirement transaction rollback, unchanged inventory after rollback, successful retry, final verified terminal rows and raw table/UPDATE/DELETE denial. Synthetic historical restore/envelope preparation is NON-SECURITY fixture evidence only.

## Integration diagnostics resolved without weakening assertions

The diagnostic combined integration at 5ef272a had 15 failures; the same tests reproduced here before correction.

- social identity-route/read-route/read-race: the B6 fixture installed only pre025 privileges/owners. The new detached list query lacked SELECT on survivor-only CounterpartConversation/CounterpartMessage/CounterpartReadWatermark; the missing closed detached_ack_v1 grant/owner also turned unknown identities into UNAVAILABLE. Updated only fixture provisioning using the existing dedicated NOLOGIN deletion owner, survivor-projection SELECT and exact closed ACK EXECUTE. No direct detached DML or retention read rights; active route/service/DTO/assertion bytes unchanged. Existing identity-oracle equality, ACK monotonicity, microsecond/UUID ordering and two-connection race tests now pass.
- closure-inventory: compose the frozen object inventory with additive protected-objects-025, preserve exact equality, and classify the025 signatures/private tickets explicitly. This remains an inventory with named adequacy limits, not universal per-cell proof.
- function-body-drift: compose the frozen versioned manifests through025, retain exact body/parser-attribute equality and count, and mutate/restore every installed signature. All126 routines reached/restored, plus existing semantic same-signature replacement denial.
- subject-fence: retain exact full-row equality and explicitly assert the six added025 default fields; no timestamp/deadline/failure state accepted at bootstrap.

## Executed commands and outputs

All PostgreSQL runs used the existing pinned disposable PostgreSQL harness (server_version_num170006), unique test schemas, actual restricted LOGIN connections and withSuiteGate/waitForQuietWindow. Quiet windows reported foreign_work_seen=false. No heavy gates overlapped; each database was cleaned up and its lock released.

1. Red before behavior change:
   CARDALOG_DISPOSABLE_DB=1 node docs/b8/evidence/run-deletion-focused.mjs tests/db/lifecycle/deletion-retention-sql.test.ts tests/db/social/identity-route.test.ts tests/db/social/read-race.test.ts tests/db/social/read-route.test.ts tests/db/transactions/closure-inventory.test.ts tests/db/transactions/function-body-drift.test.ts tests/db/transactions/subject-fence.test.ts
   Exit1: 16 failed /18 passed /0 skipped,7 files. Includes new JOURNAL_RETIREMENT_BLOCKED regression and all15 reported integration diagnostics. Captured deletion-r5-red.log.
2. Manifest regeneration:
   CARDALOG_DISPOSABLE_DB=1 node docs/b8/evidence/run-deletion-artifacts.mjs
   Exit0. Fresh PostgreSQL generated the025 body and protected-object manifests; protected objects byte-identical. Earlier versioned manifests and migrations001–024 unchanged.
3. Same seven-file focused command after correction:
   Exit0:34 passed /0 failed /0 skipped,7 files. Captured deletion-r5-focused-green.log. Then strengthened exact digest and rollback-state assertions; those ran in the final clean candidate gate below.
4. Clean implementation candidate PostgreSQL:
   CARDALOG_DISPOSABLE_DB=1 node docs/b8/evidence/run-deletion-focused.mjs tests/db/lifecycle/deletion-*.test.ts tests/db/lifecycle/retention-characterization.test.ts tests/db/schema/*.test.ts tests/db/social/*.test.ts tests/db/transactions/closure-inventory.test.ts tests/db/transactions/function-body-drift.test.ts tests/db/transactions/subject-fence.test.ts
   Exit0:219 passed /0 failed /0 skipped,40 files; duration216.35s, gate222490ms. Includes empty installation, seeded001–024->corrected025 upgrade, every deletion test, all schema/social tests and the affected transaction contract tests. Captured deletion-r5-candidate-pg.log.
5. Clean implementation candidate non-DB gates:
   node docs/b8/evidence/run-deletion-candidate-gates.mjs
   Exit0, gate131614ms, printed CANDIDATE512afc349db7f97d299a4c49e07c3f4c152be4c1. Each step exit0:
   -24 historical migration checksum identities
   -node_modules/.bin/prisma generate
   -node_modules/.bin/eslint . --max-warnings 0
   -node_modules/.bin/tsc --noEmit
   -node_modules/.bin/tsc -p tsconfig.worker.json
   -node_modules/.bin/vitest run --config vitest.config.ts:324 passed /0 failed /0 skipped,42 files
   -node_modules/.bin/next build --webpack:44 static pages
   -node --test tests/lifecycle/key-deadline-checkpoint.mjs:1 passed /0 failed /0 skipped; proves ordinary unlink UNSAFE, not irreversible expiry
   -git diff --check
   Captured deletion-r5-candidate-gates.log.
6. git diff --exit-code 512afc349db7f97d299a4c49e07c3f4c152be4c1 -- prisma src app tests: exit0 after gates. git status --short clean before evidence commit; git diff --check exit0.

## Exact SHA256 old -> new

- migration025:5674c9600655fbde574b0dd6fa14e083b3b0d62aa98a4180b8048ed9fbad5d22 ->64c92524f60c4f9374e28821f693de88f895a1bb595f8c5a26ecf382341913b9
- function-body-contract-025.json:56975ce9ed16af7394174417450f9a9ffa20be7ebd18999267784747638c7f07 ->22e414e56cf035e89853aa91806d348228b5b712baf4727dfcbbf7bed3649e99
- protected-objects-025.json unchanged:d9798fd1137b233fbf3ee80d65df1ea2ba22f7ff1cc637b63dfaa4192322c9b1
- The sole semantic body change is app.retention_observe_inventory_v1(uuid,bigint,boolean):d1299ce1ee99d5a5c81c9220750215a14edce3fda57c25a0ca7824efa5186cfa ->5dee2a1bb3b59188a40e1e808d7583af5f2e8726218db76e079f6c3c0ef2753d. Generator also changed JSON entry order; other body values are unchanged.
- deletion-r5-red.log:556d02f2e89f972209464b2e5871a883f6d11384627faa5d1845ef3d004fcf2f
- deletion-r5-focused-green.log:770e8e6c7f3d60b553946bd9e09c5cbb109a4281e6efa071f23c953eb5d4c9b8
- deletion-r5-candidate-pg.log:b6c5cac7e9ed0a3707c1ea9aec3386a1b115d6cbc1a9dd556551a482cc22d1b7
- deletion-r5-candidate-gates.log:9f7aade393d55dc9e6ad62ca4129bd108d911ec1b4650205b30b76028c5fb033

## Handoff, ownership and limits

IMPLEMENTED/REAL PG: multi-journal terminal progression, exact reseal and transactional retry; shared installation/body/default/fixture compatibility. API/ACL unchanged; exact signatures remain in prisma/deletion-contract.ts and PgRetentionRepository in src/server/lifecycle/projection.ts.

NON-SECURITY: synthetic ciphertext and injected authority/envelope/restore event. SQL observations/delivery acknowledgements are external adapter assertions, not physical destruction proof.

BLOCKED/NOT TESTED: external irreversible exact-deadline key destruction, worker-down expiry, backup-copy resistance, real authenticated envelope/journal/inventory adapters, real backup/object deletion and restore traffic-unseal. Production defaults remain UNAVAILABLE. No daemon/hourly<=1h SLA, Docker/image/listening browser/remote CI evidence from this run.

DOWNSTREAM: independent exact-SHA correction readback before remerge; existing retention t_718224c3 must explicitly merge the final exact handoff and add the higher-level two-journal interrupted/retry regression. It retains R2 completed-restore correction and full fresh external complete-manifest authentication. Existing integration t_7cca9506 must consume accepted exact heads, rerun the full combined suite/packaging gates, then independent QA. This expanded40-file developer gate is NOT the full combined600-test integration gate and cannot accept diagnostic5ef272a. No new card/cycle/same-card review lane created.

Hotspots: prisma/migrations/202610290025_deletion_compaction/migration.sql and prisma/function-body-contract-025.json; sole025 ownership remains here. Return SQL defects here, no026/parallel migration writer. No historical migration/table-history rewrite, external publication, main/push/PR/deployment, service installation, credential change or spending.
