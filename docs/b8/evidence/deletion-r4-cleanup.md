# B8 bounded cleanup-claim correction

Task t_a2d9fb0f; branch cardalog/b8-deletion; isolated worktree /opt/data/cardalog-team/implementation/worktrees/b8-deletion.
Base 4638bacb0867058f2af1c8a8f579bc651ad00542. Verified clean implementation 62d6acf2ad9ada6d6fa4c05716cc9959b1ba46b4. Final handoff adds this documentation only; exact final SHA/tree comparison are on the card.

## Review defect and correction

retention_claim_cleanup_v1 previously changed an expired fifth-attempt job to QUARANTINED but appended it to the returned executable array. PgRetentionRepository.claimCleanup intentionally returns executable job capabilities without a state discriminator; a consumer could perform external work before acknowledgement failed.

The claim function now writes quarantine durably, clears run_id/lease_until and does NOT return exhausted work. Attempts/fence remain at five; no sixth capability is minted. Claims below exhaustion keep existing bounded SKIP LOCKED selection, new run UUID and monotonic fence. SQL/typed signatures, schema and ACLs are unchanged. No retention orchestration changes, migration026 or historical edits.

New real restricted-LOGIN regression drives all five claims via PgRetentionRepository, advances only the fixture lease using the migrator, verifies fresh run/fence on takeover, excludes overlapping claims, rejects old acknowledgements, and after fifth expiry proves empty returned jobs, durable QUARANTINED/attempts5/fence5 with null run/lease, terminal exclusion and raw SELECT/UPDATE denial. Fixture synthetic envelope remains NON-SECURITY evidence.

Changed implementation files:
- prisma/migrations/202610290025_deletion_compaction/migration.sql
- prisma/function-body-contract-025.json
- tests/db/lifecycle/deletion-cleanup-contract.test.ts

Protected-object manifest was regenerated from PostgreSQL and remains byte-identical. Generated body manifest has incidental catalogue ordering changes; only retention_claim_cleanup_v1 body hash changes semantically (5160d42eac7f27c62b7d70880206ff255fb5182bf16e1f1f742a1a7688741628 -> 72f48ae980e0e7201666428d0dc3e304de9e3e86a2e08571db82c6580edd43b1).

## SHA-256 old -> new

- migration025: db35459d2b663bd02ea7e2b3063960c4c12284bd1b76265084e137cd3b5dbfbd -> 5674c9600655fbde574b0dd6fa14e083b3b0d62aa98a4180b8048ed9fbad5d22
- function-body-contract-025.json: 4623255c057edb963a381c550a3c82799be9f02146a73d4ce1f220dbb5818244 -> 56975ce9ed16af7394174417450f9a9ffa20be7ebd18999267784747638c7f07
- protected-objects-025.json: d9798fd1137b233fbf3ee80d65df1ea2ba22f7ff1cc637b63dfaa4192322c9b1 -> unchanged d9798fd1137b233fbf3ee80d65df1ea2ba22f7ff1cc637b63dfaa4192322c9b1

All24 historical migration checksums independently passed candidate audit against PREREQUISITES.json.

## Actual commands/results

Logs below are relative to this explicit durable project worktree; all heavy commands used existing exclusive suite lock/quiet-window machinery and report foreign_work_seen=false.

1. Before behavior change:
   CARDALOG_DISPOSABLE_DB=1 node docs/b8/evidence/run-deletion-focused.mjs tests/db/lifecycle/deletion-cleanup-contract.test.ts
   exit1; 1 pass/1 fail. Regression received one QUARANTINED job instead of empty array. Log .verification/b8-deletion/r4-cleanup-red.log.
2. CARDALOG_DISPOSABLE_DB=1 node docs/b8/evidence/run-deletion-artifacts.mjs
   exit0; real disposable PostgreSQL170006 generated both manifests. Log r4-artifacts.log in same directory.
3. CARDALOG_DISPOSABLE_DB=1 node docs/b8/evidence/run-deletion-focused.mjs tests/db/lifecycle/deletion-cleanup-contract.test.ts tests/db/lifecycle/deletion-retention-sql.test.ts tests/db/lifecycle/deletion-upgrade.test.ts
   exit0;12 pass/3 files/0 fail/0 skip. Log r4-cleanup-green.log.
4. Clean implementation62d6acf broad PG first attempt:
   CARDALOG_DISPOSABLE_DB=1 node docs/b8/evidence/run-deletion-focused.mjs tests/db/lifecycle/deletion-*.test.ts tests/db/lifecycle/retention-characterization.test.ts tests/db/schema/*.test.ts
   Terminal gateway reported420s timeout. Log r4-candidate-pg.log records147 pass/2 fail: both schema/migrations.test.ts tests hit their unchanged120s timeout; no assertion mismatch reported. No live children remained on inspection. Following && candidate gates did not execute.
5. node docs/b8/evidence/run-deletion-candidate-gates.mjs
   Initial foreground timeout300s interrupted build TypeScript (child143); generation/lint/both typechecks/324 unit had passed. Preserved r4-candidate-gates.log. No source/test/config changes made in response.
6. Same candidate command, tracked background then process wait:
   exit0. Log .verification/b8-deletion/r4-candidate-gates-retry.log; gate116649ms. All24 historical checksum audit, Prisma generation, eslint . --max-warnings0, tsc --noEmit, tsc -p tsconfig.worker.json, vitest unit324/42 files/0 skips, Next production build44 static pages, unchanged negative key test1/0 failures/0 skips, git diff --check pass.
7. Same broad PG command as step4, tracked background then process wait:
   exit0. Log .verification/b8-deletion/r4-candidate-pg-retry.log; gate242146ms. Real disposable PostgreSQL170006;149 pass/26 files/0 fail/0 skip. Includes corrected025 fresh install, seeded001-024 upgrade, restricted LOGIN, raw denial, cutoff, journal/inventory/restore/purge and cleanup regression. Previously timed-out two migration tests pass unchanged. This is the focused26-file gate, NOT combined full project DB acceptance.

## Handoff and status matrix

IMPLEMENTED/TESTED: exhausted physical-cleanup recovery cannot expose an executable job. Restricted runtime privileges and existing SQL/typed signatures unchanged. Full five-seam contract remains documented in deletion-r3.md; this correction supersedes its migration/body hashes and exact candidate only.

NON-SECURITY: synthetic encrypted-envelope/authority progression exercises software only. Queue acknowledgements are external adapter assertions, not physical-erasure proof. Negative copied-key test still proves ordinary unlink unsafe.

BLOCKED/NOT TESTED: external irreversible exact-deadline destruction, worker-down external execution, backup-copy resistance, authenticated envelope/key/journal services and actual external erasure/expiry remain unproved; default UNAVAILABLE unchanged. Docker/image, listening server/browser, remote CI, full combined integration and independent QA not performed by this correction.

Retention t_718224c3 must wait for independent readback of corrected exact SHA, explicitly merge it and consume claimCleanup/finishCleanup unchanged; dependency completion is not a merge. Integration t_7cca9506 owns combined gates and independent QA handoff. No B8/release acceptance, push, PR, main write, deploy, infrastructure installation or paid/external service action. Shared hotspots remain migration025 and its body manifest; return further SQL defects to this sole owner.
