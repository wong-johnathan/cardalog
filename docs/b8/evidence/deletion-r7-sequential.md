# B8 deletion r7 — sequential participant minimum correction

Task t_a2d9fb0f; branch cardalog/b8-deletion; workspace /opt/data/cardalog-team/implementation/worktrees/b8-deletion.
Base/rejected input: b244b0acec7f2f4d705f0ef48e4500b1260889b6. Verified implementation and test SHA: 1742e2484ffd92b7802ba0936292be71980c8e68. Final handoff commit adds only this report, audit script/result and candidate logs; its exact SHA is recorded in the task completion. Independent exact-SHA review is REQUIRED before retention rebase. This is implementation handoff, NOT independent acceptance or B8/release completion.

## Defect and correction

Independent review deleg_96c82d0f correctly rejected r6: after the first participant deletes, original Reservation/Transfer history is removed and the survivor owns only CounterpartBusiness/CounterpartAcquisition plus its own ledger/lot/corrections. Its later deletion extracted no private facts and could destroy these without sealing a minimum.

Migration025 now discovers a single sorted, bounded union of original reservation IDs and subject-owned compacted terminal-effect IDs. The same <=100 aggregate limit covers both representations, including mixed batches. Before external sealing, extraction counts compacted financial/cost corrections toward the existing <=1000 dependent bound and all selected roots toward the existing <=1000 staged-envelope finalization capacity. Existing 16MiB staging and per-envelope byte limits are unchanged.

The compacted minimum is explicitly marked evidence_source=COMPACTED. It contains only available survivor-owned truth:

- Common: evidence_version, evidence_source, terminal_effect_id, role, outcome, variant_id, condition, quantity, agreed_unit_price_cents, completed_at.
- BUYER: original agreed acquisition quantity/cost/provenance and acquired_at from its CounterpartAcquisition; today's quantity/unit cost/provenance/cost_version from its Lot; its own typed cost-correction before/after/provenance/version/timestamp minimum. Allocation ordinals are empty because that removed association must not be fabricated. No seller cost, ledger or financial correction fields.
- SELLER: its independently owned ledger kind/quantity/proceeds/cost/gross and its financial-correction before/after numeric fields/timestamps. accepted_revisions and sale_allocations are empty and expressly do NOT assert that original acceptance never existed: removed original history is unavailable, not reconstructed. No deleted buyer's private basis.

No source lot/allocation/receipt/contact/message/photo/free-text reason fields are added. Original-chain evidence shape and extraction remain intact. PgDeletionRepository's existing sealing path automatically consumes these facts; DeletionPrivateMinimum gains only the internal optional COMPACTED marker, not a public DTO.

Under the existing sorted User locks, phase/run/fence/checkpoint admission, stock advisory/row locks and selected lot locks, deletion_project_v1 re-derives exact facts and verifies envelope digests. It stages every selected envelope before removing the selected compacted business/acquisition roots, in the same transaction/checkpoint. Owned lots/ledger/corrections then use existing bounded cleanup. deletion_cleanup_v1 rejects any remaining subject-owned CounterpartBusiness, preventing a direct cleanup bypass. No new entry signature, ACL, table, trigger exemption, GUC authority, migration026 or broad runtime grant.

Only three existing body manifest entries changed: deletion_facts_v1(uuid,integer), deletion_project_v1(uuid,uuid,bigint,bigint,integer,jsonb), deletion_cleanup_v1(uuid,uuid,bigint,bigint,integer). Protected-object manifest regenerated unchanged. Existing sole025 ownership and ordinary guards remain in force.

## Executed evidence

All PostgreSQL runs used the existing disposable PostgreSQL harness, server_version_num=170006, exclusive shared suite gate and quiet window; no foreign heavy work observed. Restricted tests assert session_user=current_user and NOSUPERUSER. Synthetic success envelopes are labelled NON_SECURITY_TEST_DOUBLE and are NOT encryption/security proof.

1. Red baseline:
   CARDALOG_DISPOSABLE_DB=1 node docs/b8/evidence/run-deletion-focused.mjs tests/db/lifecycle/deletion-sequential-minimum.test.ts
   Exit1, 2 failed/0 passed/0 skipped. Both second-subject project calls unexpectedly resolved despite default unavailable envelope. Log deletion-r7-sequential-red.log.
2. Artifact generation:
   CARDALOG_DISPOSABLE_DB=1 node docs/b8/evidence/run-deletion-artifacts.mjs
   Exit0; generated body/protected manifests from real PostgreSQL. Final log deletion-r7-artifacts-final.log.
   Development failures preserved: first implementation hit a PL/pgSQL record/alias ambiguity (b.acquisition_id); next focused run exposed cleanup owner_id ambiguity. Both qualified/renamed without weakening assertions. Logs deletion-r7-sequential-green.log and deletion-r7-focused.log. No failures omitted or represented as passes.
3. Focused final:
   CARDALOG_DISPOSABLE_DB=1 node docs/b8/evidence/run-deletion-focused.mjs tests/db/lifecycle/deletion-sequential-minimum.test.ts tests/db/lifecycle/deletion-retained-minimum.test.ts tests/db/lifecycle/deletion-bounds.test.ts
   Exit0, 23 passed/3 files/0 failed/0 skipped. Log deletion-r7-focused-final.log.
   New regressions cover both deletion orders with postcompaction buyer basis correction or seller financial correction; exact second-subject plaintext fields before source removal; absent former identity/private text; unavailable envelope and wrong digest preserve sources/checkpoint; successful projection followed by explicit ROLLBACK preserves compacted root and leaves no staging; stale fence denies; committed checkpoint retry cannot duplicate staging; final destructive cleanup removes owned source rows; direct staging read denies. Third test mixes101 compacted cancelled roots and1 original terminal root, processes exactly100 then2 via fresh repository, and proves direct PROJECTING cleanup denial while any unsealed terminal roots remain.
4. Expanded candidate PostgreSQL:
   CARDALOG_DISPOSABLE_DB=1 node docs/b8/evidence/run-deletion-focused.mjs tests/db/lifecycle/deletion-*.test.ts tests/db/lifecycle/retention-characterization.test.ts tests/db/schema/*.test.ts tests/db/social/*.test.ts tests/db/transactions/closure-inventory.test.ts tests/db/transactions/function-body-drift.test.ts tests/db/transactions/subject-fence.test.ts
   Exit0, 242 passed/43 files/0 failed/0 skipped; gate276148ms. Log deletion-r7-candidate-pg.log. Includes clean001–025 install, seeded001–024->025 preservation/install, real restricted ACL/body drift and ordinary social/deal/retention guards, existing UNKNOWN/ZERO/RECORDED minimum and G03 bounded/replay/finalization coverage. This expanded developer gate is NOT the downstream full combined integration suite.
5. Candidate non-DB gates:
   node docs/b8/evidence/run-deletion-candidate-gates.mjs
   Exit0; gate117389ms; log deletion-r7-candidate-gates.log. Audited24 historical migrations byte-identical; prisma generate, eslint . --max-warnings0, tsc --noEmit, tsc -p tsconfig.worker.json, vitest run --config vitest.config.ts (324 passed/42 files/0 failed/0 skipped), next build --webpack (44 static pages), unchanged negative unlink test (1 passed/0 failed/0 skipped), git diff --check all exit0. Negative unlink PASS explicitly means backup key still decrypts: irreversible destruction NOT proven.
6. Audit:
   node --check docs/b8/evidence/audit-deletion-r7.mjs
   node docs/b8/evidence/audit-deletion-r7.mjs
   Both exit0. deletion-r7-audit.json records old/new hashes, exactly25 migrations/no026,24 historical byte identities, no added/removed routines and the three changed bodies. Source/tests/prisma/app equality against verified1742e24 checked before final evidence-only commit and again afterwards.
   Final staging check of raw logs exits2 solely for Next stdout progress carriage-return/trailing spaces at candidate-gates.log113–115, retained verbatim. Non-log staged diff check and clean final working-tree diff check exit0; this is not a source lint/build failure.

## Exact hashes

Migration025:
  old636a35cb366126e109e7d093305197e094bf53a62962ca34d07a4ced3edcc13e
  newc5dd77a4b2f1de3fed69f0742f210807b526a7f1073e67042303bb98c6aa63af
Body025:
  old36267e5212340b28425e347f9f94ff6b5bf38640a4b465a36e147f2006b54683
  newe41b33b6a309a8eeb8fb64a42ecc4578fcb5b1ab8c9308cf04d5942e185a78fb
Protected025 unchanged:
  d9798fd1137b233fbf3ee80d65df1ea2ba22f7ff1cc637b63dfaa4192322c9b1

Corrected025 is tested from fresh or001–024 only; no applied-migration checksum rewrite, history-table update or downgrade is authorized.

## Handoff and status matrix

IMPLEMENTED/real PostgreSQL: available compacted survivor-private terminal minimum is sealed before second-participant destructive cleanup; typed allowlist, atomic digest binding/checkpoint, shared root/dependent/finalization bounds, guard rollback, stale fences, idempotent checkpoint recovery and raw staging denial. Original-chain positives and ordinary active behavior remain green. Changed production/test files: migration025, function-body-contract-025.json, src/server/lifecycle/projection.ts, tests/db/lifecycle/deletion-sequential-minimum.test.ts. Additional files are docs/b8/evidence/deletion-r7-* and audit-deletion-r7.mjs.

NON-SECURITY: all successful envelope/preparation cases use synthetic doubles; no real encryption, external journal authority, destruction attestation, backup-copy resistance or power-loss durability proof. SQL cannot restore removed history and does not pretend to do so.

DOWNSTREAM: independently review exact final SHA before t_718224c3 explicitly merges it and closes its existing G02 scalar/cursor proof. t_7cca9506 must wait for accepted deletion and retention heads, then perform fresh full combined integration/worker/packaging/CI-parity verification and independent QA. G04/G05 remain with assigned downstream owners. Rejected b244b0a,87767c33 and earlier diagnostic integration heads remain rejected as acceptance artifacts. Pre-created retention/integration/root cards inspected; complete this implementation phase to release the existing graph, not same-card duplicate review or a new task graph.

BLOCKED/NOT TESTED: real irreversible exact-deadline/worker-down destruction, backup-key-copy resistance, actual envelope/key/journal/inventory adapters, real backup expiry/restore, runnable daemon/hourly<=1h cleanup SLA, Docker/image, listening browser/routes/load and remote CI. Production authority/envelope defaults remain UNAVAILABLE. Original external B8 t_ea0c16a0 and human release gates unchanged. No B8/release acceptance, F3 release, push, PR, main write, deploy, installation, credentials or spending.
