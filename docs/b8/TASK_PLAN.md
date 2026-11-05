# TASK_PLAN — B8 continuation / b8-contract-r1

Project/board: Cardalog/cardalog. Lead task t_e91dc8aa. Local root /opt/data/cardalog-team/implementation/cardalog. Original approved plan remains /opt/data/cardalog-team/workspace/TASK_PLAN.md; this additive scoped plan does not modify approved artifacts. Exact authority, hashes, shared types/schema and invariants: IMPLEMENTATION_CONTRACT.md.

Start b39c6483b9700faa7f28ae92fcd52d06e8f3f792, recovered clean. New local contract commit descends from it; its exact SHA is recorded in lead handoff/card comments and used as the initial base of every allocated worktree. Accepted B5/B6 merges already exist; no rollback/remerge. 001–024 byte-identical. PREREQUISITES.json records every checksum and source. New schema is025 only; F3 retains026.

## Graph and release guard

Existing cards only; no duplicate implementation/integration/QA/human gate:

    t_e91dc8aa -> sharing/export t_aaa2b12f
    t_e91dc8aa -> deletion+025 t_a2d9fb0f -> retention t_718224c3
    sharing/export + deletion + retention -> integration t_7cca9506
    integration -> independent QA t_bcf7ecbc -> existing human gate t_e66cb97e
    all existing continuation prerequisites -> root t_9ddc78e8

The three implementation cards currently share b8-lifecycle incorrectly. COORDINATOR_AMENDMENTS.json is the exact required addendum/workspace/edge manifest. Do NOT complete this contract task or dispatch implementation until those amendments are applied and read back, or an independent coordinator prerequisite gates every affected card. Native task tools have no body/workspace update operation; do not mutate SQLite from a worker to fake that capability. Distinct branches/worktrees are preallocated, not just prose promises. One concurrent devbackend/profile; independent sharing and deletion may be logically parallel but are not permission to exceed host/profile limits. Retention is explicitly after deletion025, because its SQL/queue/read boundary depends on that schema. No worker waits on integration it must feed.

Release gate t_e66cb97e was read back blocked/unassigned. Link this QA to that existing gate; do not create/complete/unblock another gate. External-key blocker original t_ea0c16a0 remains blocked. Root completion means continuation handoff only, not B8 acceptance; root must preserve the matrix and merge integrated exact SHA before supplying025 to F3. Publication requires separate named actor/exact SHA permission, then PR+required exact-head green CI, then human approval. None authorized here.

## Worker allocations

All paths below are under /opt/data/cardalog-team/implementation/worktrees, isolated branches cardalog/<directory>. All cards read this contract from their pinned contract commit and /opt/data/cardalog-team/workspace/contracts/B8.md. Each has7200s/max2 deliberate repair/verification attempts, max5 transient job retries, escalation to lead/coordinator; no self-delegation.

### t_aaa2b12f — devbackend — b8-sharing-export

REQ-006/026, AC-011/012/044/059/060 plus cross-cutting AC-020/021. RECOVERY/regression, not a rewrite: b39 already implements four sharing combinations, contacts default-off, strict public projections, no-store/noindex headers, formula-safe CSV and SIMPLE decklist omissions. Inspect and reuse all of it. Own only src/server/sharing/**, src/server/exports/**, app/api/sharing/**, app/api/export/**, tests/unit/sharing-export-http.test.ts and tests/db/lifecycle/sharing-{export,runtime}.test.ts. No src/contracts/lifecycle.ts, calendar/key files, schema/config or UI edits. Missing UI integration remains F4, not new backend UI. Add only demonstrated gaps. Must test consent revocation on a second read, four combinations, disabled/unverified users, explicit off contact keys, no owner cost/lot/history/finance, formula-prefix and RFC4180 roundtrip, per-game omitted item/field manifest. Existing mixed tests/unit/lifecycle-boundaries.test.ts remains unchanged; put new sharing tests in tests/unit/b8-sharing-*.test.ts to avoid collision. If recovery is already complete, return base SHA plus actual fresh verification, not duplicate implementation. Handoff docs/b8/evidence/sharing.md in own branch, exact SHA/commands/counts/omissions.

### t_a2d9fb0f — devbackend — b8-deletion

REQ-011/021/026, AC-038/042/059/060 and cross-cutting AC-020/021. NEW state machine/projection plus B4 compatibility. Sole025/schema/shared API owner, following IMPLEMENTATION_CONTRACT.md split/compaction decision. Own prisma/schema.prisma; only new025 SQL/body artifacts+generator; additive contract composition/provisioner changes; src/contracts/lifecycle.ts; src/server/lifecycle/{service,projection,runtime,http,calendar}.ts; app/api/account/deletion/**; src/worker/deletion/{projection,reconciliation}.ts; src/server/deals/** and minimum lifecycle additions to src/server/transactions/{kernel,locks}.ts; relevant auth disable seam ONLY if required (preserve existing auth behavior). Own shared SQL/ACL/installation/function-drift test changes and new tests/db/lifecycle/deletion-*.test.ts, tests/unit/b8-deletion-*.test.ts. No retention worker/key-deadline implementation edits. Consume current key-deadline interface; retain UNAVAILABLE by default. New deletion service accepts separate envelope/authority dependencies defined in the contract; no production fake encryption. Own internal bookkeeping table definitions needed by retention too; publish exact names, constraints, typed repository methods and migration SHA in handoff before retention starts. Requirements include both roles+cleanup gate, revoke-before-batches, fences/atomic checkpoints, reconciled immutable committed completion/deadline, minimal encrypted compartment, buyer resale/correction and survivor seller financial correction after buyer deletion. For unavailable external encryption/finalization, test default denial and label synthetic fixture progression NON-SECURITY; never claim full B8 acceptance. Handoff docs/b8/evidence/deletion.md with025 checksum, source tree, exported interface signatures, executed tests and remaining external obligation. No placeholder025 or F3 edits.

### t_718224c3 — devbackend — b8-retention

Depends on t_a2d9fb0f; explicitly merge its exact clean head --no-ff before work. REQ-011/021/026, AC-038/042/059/060 and AC-020/021. NEW retention orchestration. Own src/server/lifecycle/key-deadline.ts, new src/server/lifecycle/{retention,restore,envelope}.ts, src/worker/deletion/{retention,purge}.ts, tests/db/lifecycle/retention-*.test.ts (except existing retention-characterization.test.ts, kept unchanged), tests/unit/b8-retention-*.test.ts and tests/lifecycle/key-deadline-checkpoint.mjs (preserve bytes unless separately approved). No prisma/schema/migration/provisioner/kernel/B4/shared DTO edits; route SQL defects to sole025 owner, not a parallel026. Implement default authority/envelope failure, fresh attestation orchestration, authoritative read-cutoff wrapper, journal delivery and sealed restore, bounded queues/inventory reconciliation. Call schema owner's existing recipes, no alternative projection SQL. Read denial is software evidence, not key destruction. Journal outside DB/backup and external destruction remain unavailable, not implemented by a local journal file. Preserve negative file test. Report verified actual infrastructure vs NON-SECURITY doubles vs BLOCKED external authority. Handoff docs/b8/evidence/retention.md exact SHA and queue/restore/default-denial evidence.

### t_7cca9506 — techlead — b8-slice-integration

After every implementation card. Explicitly merge exact accepted B7 test-only correction 8aae5dbc5709bdbfcc4847853ffdc9ef562336e3, sharing head, deletion025 head, retention head in that order (record ancestor skips). Do not merge mutable branch tips or assume dependencies merge files. No main/remote action. Review025 guarded scope, least privilege, no B4 regression, no identity/cost reconstruction, no fake key authority, shared-file hotspot union with accepted022–024. Schema defects return to025 owner; do not independently author another migration. Run combined commands below with one suite lock/quiet window; migration fresh+upgrade, ACL/body and historical checksum tests mandatory. Compare relevant CI scripts; own actual worker command and Docker/image preflight+build if available/authorized, backup/restore and rollback evidence disposition, no silent unowned ops. Read-only Docker unavailability is BLOCKED/NOT TESTED, never install daemon. Migration deploy before compatible writer enablement; incompatible previous writer stays fenced. Forward repair preferred, no lossy downgrade or restore with resurrected identity. No deployment performed. Deliver docs/b8/evidence/INTEGRATION_REPORT.md and exact clean candidate SHA with test counts and status matrix. Preserve root handoff independently; no QA repair delegation.

### t_bcf7ecbc — qa — b8-slice-qa

After integration, detach own worktree to exact integration SHA (record it). All requirements above. Independently rerun/adversarially verify real DB rows/commit/fences/cutoff/raw privacy, both delete directions, survival resale/corrections, sharing and export privacy, default unavailable/final-launch denial and negative file test. Assess adequacy, not just count green tests. QA writes /opt/data/cardalog-team/workspace/qa-r4/B8/TEST_REPORT.md or own task attachment, NOT developer B8-INDEPENDENT-SLICES.md, implementation/tests/verify/generated files. Return defects/owner and exact reproduction SHA. Do not fix code or delete failed tests. Record external exact-deadline/worker-down/backup-copy evidence BLOCKED, and actual Docker/external/journal checks NOT TESTED when unavailable. QA recommendation does not approve B8/release.

## Commands and evidence

Existing pinned node_modules is available only in original worktree; dependencies in new worktrees are NOT provisioned by this plan. Workers may use approved pinned project-local tooling already installed, verify pnpm-lock identity, and must not share mutable generated-client/build output between concurrent workers. No global tools/infrastructure install. Use package runner if available; actual fallback paths below match the preserved worktree:

    node_modules/.bin/eslint . --max-warnings 0
    node_modules/.bin/prisma generate
    node_modules/.bin/tsc --noEmit
    node_modules/.bin/tsc -p tsconfig.worker.json
    node_modules/.bin/vitest run --config vitest.config.ts
    node_modules/.bin/next build --webpack
    CARDALOG_DISPOSABLE_DB=1 node scripts/run-suite.mjs db
    node --test tests/lifecycle/key-deadline-checkpoint.mjs

Focused lifecycle PG runs must use existing suite gate+disposable harness, not omit opt-in or run skips green; consult scripts/run-suite.mjs before narrowing. Integration owns exclusive full gate after all merges; no DB/Next/browser overlap. Runtime commands, exact exits/pass/fail/skips/counts, quiet-window evidence, fresh/upgrade schema parity, rollback/sealed-restore limitations and raw inspection are required. Migrations001–024 match PREREQUISITES.json;025 has one owner and checksum. The prerequisite verifier intentionally fails after025 exists; compare its baseline entries instead of pretending that failure is historical drift.

## Planning evidence, not product evidence

Executed this lead turn: repository/branch/status/ancestry, accepted source checksum comparisons, approved design hash comparisons and negative file test1/1. A first audit attempt correctly failed because accepted B7 test-only8aae5db is not an ancestor; corrected audit distinguishes byte source from ancestry and requires integrator merge. No full app/PG/build/image/key/restore gate rerun by this documentation task. Preserved b39 developer evidence is upstream only:267 unit,546 full PG,8 focused PG,lint/generate/typechecks/build as recorded in workspace/handoffs/B8-INDEPENDENT-SLICES.md, NOT newly reproduced here.

Planning completion is distinct from implementation/integration/QA/delivery. Coordinator amendment readback is required for dispatch safety; do not wait for gated implementation results once that prerequisite is satisfied. No human gate may be completed by a worker.
