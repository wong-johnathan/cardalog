# Deletion correction R6 — QA-01 / G03 developer handoff

Task: t_a2d9fb0f, sole migration025 owner. Branch cardalog/b8-deletion. Base/resumed clean SHA f7410c450ecb8e0239c10c48a33dba168a693f45. Reviewed failed integration87767c33b8a91d3d637c2b6aa740c8d678205077 is NOT accepted or merged here.

Verified exact source/test candidate: 52fde82ecd1e55f670e8c7cfd8be83624067bfe2. Implementation commit fd20f5b9f9457e7f02d673d222317c45e5a2b8fd;52fde82 adds two buyer UNKNOWN/ZERO tests, audit utility and retained logs only. Final handoff commit adds this report and copies of actual final logs/audit only; its exact SHA is recorded in the Kanban lifecycle handoff. No production source/test difference from verified52fde82 is permitted in that final commit.

Scope authority: coordinator comments528/529 reopen the existing025 card for B8-QA-01/G01 and G03, retaining b8-contract-r1, original B8 contract and DATA_DESIGN217/219/221/225. No new task/edge, migration026, historical edit, scope/design waiver, publication, main write, deployment, installation or spending.

## Correction

### QA-01: minimum supplied before destructive compaction

Migration025 deletion_facts_v1 now builds an explicit role-private allowlist; PgDeletionRepository serializes those exact facts into the existing external envelope boundary BEFORE calling guarded destructive projection. The SQL recomputes their SHA256 digest under existing sorted User/fence/checkpoint locks and requires exactly one matching sealed envelope per aggregate before any source removal. The new DeletionPrivateMinimum TypeScript union documents the private SQL/envelope contract; this is not a public DTO or an encryption implementation.

Common fields: evidence_version1, terminal effect, role/outcome, catalogue variant, condition, agreed quantity/string-cent price, completion instant. These facts do not copy participant, original lot/allocation/revision/receipt/listing IDs or free-text audit/contact/content fields.

SELLER minimum: accepted revision numbers/causes/times and quantities/price/effective totals/recorded vs defaulted counts; per-revision ordinal/quantity/source cost/provenance/effective cost/default flag/accepted cost version; terminal sale allocation scalar facts; original SALE ledger quantities/proceeds/cost/gross; ordered financial-correction before/after monetary triples; cost corrections scoped to this aggregate's source lots and subject actor, with allocation ordinals/versions/scalar before/after facts. No arbitrary ledger evidence JSON, correction reason or actor is copied. UNKNOWN source cost remains null with defaulted=true and effective0; explicit zero remains RECORDED_ZERO/defaulted=false, not UNKNOWN.

BUYER minimum: accepted acquisition quantity/agreed unit basis/provenance separately from current own lot quantity/unit basis/provenance/cost version/acquired time; own lot cost-correction scalar minimum. Original agreed acquisition150 remains150 after current basis77,0 or UNKNOWN/null. Buyer payload has no seller allocations/revisions/ledger/financial corrections or seller basis, even when source seller costs are UNKNOWN/ZERO/positive.

Existing survivor-owned split/compaction remains unchanged: no neutral-party full private chain, no new ordinary finance/read grant, no changed active DTOs, no change to counterpart resale/current correction truth. Unrelated holdings and message/photo/correction reason contents are excluded; only opaque handles/key refs/ciphertext enter staging. Synthetic01 ciphertext exercises orchestration only and is explicitly NON_SECURITY_TEST_DOUBLE. The default external envelope still refuses destructive progression.

### G03: measured bounded work and explicit finalization capacity

Existing root limit1..100 and atomic projection/checkpoint remain. Evidence extraction now enforces the dependent1000 bound BEFORE handing plaintext to the external envelope, including relevant cost corrections and sale allocations in addition to revisions/allocations/reviews/receipts/financial corrections/outbox. Projection rechecks under admission. The exact1000 dependent boundary passes;1001 across two aggregates quarantines before sealing/writing, and authorized replay with maxAggregates1 processes both without truncating or deleting poison input by an administrative workaround.

The atomic deadline/envelope move has an explicit capacity: <=1000 staged envelopes and <=16777216 ciphertext bytes per subject. Admission checks existing+incoming counts/bytes before source deletion; raw reconciliation/proposal/finalization inventory rechecks that capacity before any external scheduling. Overflow remains incomplete with null completion/deadline, fails loudly and can be quarantined; it NEVER drops required evidence, silently increases capacity, restamps a deadline or falsely claims completion. Accounts beyond capacity require owner/lead remediation and remain incomplete; this is not a launch waiver or a scalability claim. Max-capacity finalization test moves1000 synthetic one-byte envelopes to exactly the committed common purge_at, leaving zero staging rows. Actual final run measured15107ms for this1000-byte fixture, NOT maximum16MiB payload timing or an operational SLA.

New closed entry deletion_replay_v1(uuid subject,uuid failed_run,bigint failed_fence,bigint failed_checkpoint) returns void. It requires explicit DeletionReplay.v1/SUBJECT_EFFECT/r1 AND existing DeletionStep.v1 registration and subject capability; merely granting EXECUTE does not authorize replay. Uses User then DeletionRecord locks and exact failed CAS. Only ACCESS_DISABLED/PROJECTING INVARIANT_FAILURE quarantine with attempts<5 and null completion/deadline/event can replay. Preserves phase/cursor and cumulative attempts, advances checkpoint/fence, expires the old lease, then reuses ordinary lease takeover; old worker remains fenced. It cannot clear external-authority failures or uncertain finalization. Replay is explicit, not an automatic poison loop. PgDeletionRepository.replay(expected) is the narrow typed wrapper; no HTTP endpoint or default registration was added. No direct raw table/staging DML privilege was added.

## Executed red and recovery evidence

All PostgreSQL runs used the existing opted-in disposable PostgreSQL17.6 harness, actual restricted LOGINs (current_user=session_user, non-superuser), fresh per-test schemas, exclusive suite gate and quiet window. No Docker/system DB installation or production connection.

- deletion-r6-minimum-red.log: focused new minimum tests9/9 FAIL, exit1, reproducing missing role-private content, not a harness failure.
- deletion-r6-minimum-first.log: same9 tests PASS, exit0 after allowlisted extraction.
- deletion-r6-bounds-red.log:1 pass/5 fail, initial diagnostic fixture problems (ambiguous UUID/text parameter and preexisting request lacking runtime capability) explicitly preserved.
- deletion-r6-bounds-red-functional.log:2 pass/4 fail, actual missing replay entry and unbounded capacity; high-account fixture also exhausted its initial40-call cleanup allowance. Existing cleanup is intentionally1 fixed-category row/call; corrected finite fixture allowance400 handles303 owned lot/listing/stock rows, without changing production cleanup or omitting assertions.
- deletion-r6-focused-first.log:14 pass/1 fail exposed replay resetting run=NULL with nonzero fence, incompatible with ordinary CLAIM. Repaired replay to expire the existing lease with advanced fence, reusing TAKEOVER; no legacy lease guard relaxation.
- deletion-r6-focused-second.log:17 pass/1 fail; pending buyer-resale fixture incorrectly offered stock before buyer completion. Fixture now offers0 only when pending, preserving normal completed fixtures and stock invariant.
- deletion-r6-focused-third.log:18 pass, exit0; deletion-r6-buyer-cost-green.log:12 retained-minimum tests pass after adding current buyer UNKNOWN and explicit-zero cases.
- First broad/exact candidate logs:237 PostgreSQL/42 files,324 unit/42, zero skips; all static/build gates passed. Preserved as prior evidence, not substituted for final exact candidate rerun.

New tests cover actual bytes passed to seal while allocation/ledger sources still exist, exact top-level key allowlists, both roles/three source states, current buyer UNKNOWN/ZERO/positive, original UNKNOWN acceptance then explicit-zero/positive reconciliation revisions, accepted vs current correction separation, raw source removal, unrelated inventory/content omission, digest mismatch rollback and unavailable envelope;101 terminal aggregates through precommit rollback, postcommit lost ACK, stale checkpoint, fresh repository continuation, bounded cleanup and once-only finalization; dependent boundary/poison quarantine/authorized smaller-batch replay/stale replay; cumulative max5 attempts and authority failure denial; row/byte capacity and no clock change on failure. Existing rollback, survivor business/resale/correction and immutable deadline regressions were retained.

## Final exact-candidate commands / results

Ran serially from clean52fde82 (only ignored verification outputs created during gates). No overlapping DB/Next/browser work; both quiet-window scans reported foreign_work_seen=false.

1. node docs/b8/evidence/run-deletion-candidate-gates.mjs > .verification/b8-deletion/r6-final-gates.log 2>&1 — exit0; gate104884ms.
   - Audit all24 historical migrations against PREREQUISITES.json: byte-identical.
   - node_modules/.bin/prisma generate — exit0.
   - node_modules/.bin/eslint . --max-warnings 0 — exit0.
   - node_modules/.bin/tsc --noEmit — exit0.
   - node_modules/.bin/tsc -p tsconfig.worker.json — exit0.
   - node_modules/.bin/vitest run --config vitest.config.ts —324 passed/42 files/0 failed/0 skipped.
   - node_modules/.bin/next build --webpack — exit0,44 static pages.
   - node --test tests/lifecycle/key-deadline-checkpoint.mjs —1 passed/0 failed/0 skipped; proves copied synthetic key STILL decrypts after unlink, NOT destruction.
   - git diff --check — exit0.
2. CARDALOG_DISPOSABLE_DB=1 node docs/b8/evidence/run-deletion-focused.mjs tests/db/lifecycle/deletion-*.test.ts tests/db/lifecycle/retention-characterization.test.ts tests/db/schema/*.test.ts tests/db/social/*.test.ts tests/db/transactions/closure-inventory.test.ts tests/db/transactions/function-body-drift.test.ts tests/db/transactions/subject-fence.test.ts > .verification/b8-deletion/r6-final-pg.log 2>&1 — exit0,239 passed/42 files/0 failed/0 skipped; PostgreSQL170006; gate269601ms. Includes fresh001–025 installs, populated001–024->corrected025 upgrade/business-byte preservation, schema/contracts/least privilege, all deletion/social and affected transaction regressions. This is NOT the full combined integration suite.
3. node docs/b8/evidence/audit-deletion-r6.mjs > .verification/b8-deletion/r6-final-audit.json — exit0;24 historical files identical to acceptedf7410c4,25 distinct migrations/no026; semantic manifest comparison and exact hashes below. Audit verifies exact source/test candidate, not remote CI.
4. CARDALOG_DISPOSABLE_DB=1 node docs/b8/evidence/run-deletion-artifacts.mjs — final generation exit0 on disposable170006, additive025 manifest honestly regenerated; protected manifest unchanged.

Durable copies: deletion-r6-final-{gates,pg}.log and deletion-r6-final-audit.json in docs/b8/evidence. Raw stdout/ANSI/whitespace retained, not fabricated/rewritten. Failed outputs listed above remain committed. The final documentation-only handoff may contain raw-log trailing whitespace; source diff checks remain separate.

## Exact migration/API identity

025 old:64c92524f60c4f9374e28821f693de88f895a1bb595f8c5a26ecf382341913b9
025 new:636a35cb366126e109e7d093305197e094bf53a62962ca34d07a4ced3edcc13e
body025 old:22e414e56cf035e89853aa91806d348228b5b712baf4727dfcbbf7bed3649e99
body025 new:36267e5212340b28425e347f9f94ff6b5bf38640a4b465a36e147f2006b54683
protected025 unchanged:d9798fd1137b233fbf3ee80d65df1ea2ba22f7ff1cc637b63dfaa4192322c9b1

Semantic body changes only: app.deletion_facts_v1(uuid,integer), app.deletion_project_v1(uuid,uuid,bigint,bigint,integer,jsonb), app.deletion_inventory_v1(uuid), app.deletion_ticket_v1(text,text,jsonb,jsonb). Added app.deletion_replay_v1(uuid,uuid,bigint,bigint); removed none. Existing retention/read/journal/restore signatures and all historical001–024 bytes unchanged. No Prisma schema/table/column/index change, no broad ACL/provisioner grants. Existing provisioner enumerates the new closed entry from prisma/deletion-contract.ts and refuses body drift; restricted fixtures verify real installation/EXECUTE plus raw negatives. This corrected025 was exercised from001–024/fresh only; no production/applied-history rewrite or checksum repair was performed or authorized.

Production/test paths: migration025, function-body-contract-025.json, deletion-contract.ts, src/server/lifecycle/projection.ts, tests/db/lifecycle/{deletion-retained-minimum,deletion-bounds}.test.ts, deletion-runtime-fixture.ts and tests/db/schema/fixtures.ts. Synthetic seed cost is now parameterized with unchanged default100/RECORDED; unrelated existing fixtures retain their prior values. Remaining changed files are this audit/report and raw evidence logs.

## Status / downstream obligations

IMPLEMENTED + REAL PG: source-side role-private minimum extraction/digest binding before destructive terminal projection; bounded extraction; explicit finalization capacity; separately authorized fenced bounded poison replay; new content, crash/resume, boundary and raw ACL tests. Existing production defaults/ordinary guards remain fail-closed.

NON-SECURITY: all ciphertext/envelope/finalization adapters in success fixtures are labelled doubles; database rows/timestamps, current-clock SQL, staging and delivery acknowledgements are software assertions only. No real sealing/opening or external destruction attestation was exercised. Disposable DB disables production durability knobs; rollback/lost-ACK tests are not power-loss proof.

DOWNSTREAM REQUIRED: independent exact-SHA review before retention consumes this025; existing retention card t_718224c3 explicitly integrates accepted exact head and owns QA G02 real restricted scalar/cursor cross-cutoff verification (no change to that SQL seam claimed here). Existing integration t_7cca9506 runs fresh full combined suite and schema/parity/worker/packaging checks, then independent QA t_bcf7ecbc must reverify the new exact integrated candidate. Developer completion releases that lane only; failed87767c33 and earlier diagnostic candidates remain rejected. Root/F3 may consume only a later independently accepted integrated head.

BLOCKED/NOT TESTED: actual authenticated encryption/key authority, irreversible exact-deadline destruction with workers down, backup/key-copy resistance, current external journal/object/backup expiry, network-sealed real restore/unseal, runnable daemon/hourly cleanup SLA, Docker/image, listening-route/browser/load and exact-head remote CI/publication. Existing upstream worker entry is not made a daemon by these tests. G04/G05 remain with their existing owners. Original t_ea0c16a0, B8 acceptance and human release gates remain blocked; no gate was completed or waived.
