# B8 integration R3 — local software handoff, not B8/release acceptance

Task cardalog/t_7cca9506; isolated branch cardalog/b8-slice-integration, worktree /opt/data/cardalog-team/implementation/worktrees/b8-slice-integration.

Verified integrated source SHA: 1ad084507f238232858ae0f8579981bc7074b154. Final evidence-only commit is recorded on the task and in /opt/data/cardalog-team/workspace/handoffs/B8-INDEPENDENT-SLICES.md; QA must detach to that exact final SHA and confirm source-tree equality to this tested SHA. No implementation/test assertion was changed by integration. No migration was authored here.

## Authority and integration provenance

Read docs/b8/TASK_PLAN.md, IMPLEMENTATION_CONTRACT.md, original contracts/B8.md and handoffs/B8.md; approved DATA_DESIGN lines209–225. Rehashed approved PRD r0.4 e4413ade84d61b0e0484b0cd36df77d3547d2a8c70436d3f36847cd44978da3c, DATA_DESIGN r4 3cc8d04bccfb5a982b9afe5bf9357e2e79f1555df74429c45007eac7d2388cae, TECHNICAL_DESIGN r4 943922ebab6c073e32c7ba871e974901dfd14bb7d9c83886355830abfe578a1c. Contract base e641c05d710b73c448e0cc6ef5aeb659a8874009 preserves b39c6483b9700faa7f28ae92fcd52d06e8f3f792 and prerequisite integration5d3b5e95f0136b95f3eecb9229217dda1e3c6d60. Accepted B5 1eacf06d6c14fd541f66a334f4654e91b6039657 and B6 1edd058a2181e0e659cd5b485dfc7c3fa8deaebf are already integrated, not remerged.

Existing first-parent history verified:
- B7 accepted test-only8aae5dbc5709bdbfcc4847853ffdc9ef562336e3 explicitly merged at2982d77, before sharing9fa90553cd760fc087fff821569b21e996048eee at89c9497.
- Sole0256da234d79458491ca42e4cdc9157f4e316e2022c at6a62e6f, then retention92c4f2fa9bb6fe2d1c42c42db21605c5c0641859 at835c70a; corrected retention e49eaf511cec5be694054b264d5a960bb2a8c5bc at5ef272a.
- Those earlier integrated candidates835c70a/5ef272a and run1042 remain REJECTED diagnostic checkpoints, not acceptance evidence. integration-gates.{json,log} retains5ef272a diagnostics; integration-superseded-835c70a.log retains earlier diagnostics.
- Coordinator explicitly released HOLD after independent review deleg_f17be5ff accepted exact retention R3 c8d4356c0fec63e8aefbe8f1533a47fee163d897/sourcef613bc53672cd5f5a2d865e1dbfd94046dd29d8b. Sole025 f7410c450ecb8e0239c10c48a33dba168a693f45 was independently accepted upstream.
- This run explicitly `git merge --no-ff f7410c450ecb8e0239c10c48a33dba168a693f45` -> cbdc4ffe22277a271479f25bfc440f649bfb911f, then `git merge --no-ff c8d4356c0fec63e8aefbe8f1533a47fee163d897` ->1ad084507f238232858ae0f8579981bc7074b154. Both exit0 without conflicts. Exact B7/sharing heads already ancestors; no redundant merges. All four accepted exact heads checked by merge-base in fresh gate.

Independent integration readback confirms terminal JOURNAL observation invalidates then atomically recomputes the full inventory seal under the same subject lock, retaining original guards/signatures/ACL; higher-level restricted-LOGIN test commits first retirement, rolls back second, authenticates complete manifest before retry, and verifies exact digest/fences and raw denial. Existing R1 terminal observation skip and R2 finishRestore for RECONCILING/DELETED_COMPLETE/PURGED survive. Shared025 defects still belong exclusively to t_a2d9fb0f. Compacted survivor acquisition/business projections retain independent own truth, not a neutral-party private chain.

## Fresh executed gates

Command: `node docs/b8/evidence/run-integration-gates.mjs > docs/b8/evidence/integration-r3-gates.log 2>&1`, exit0. Exact command/exit/timing JSON: integration-r3-gates.json. One shared kernel flock /opt/data/cardalog-team/implementation/.cardalog-suite.lock held continuously across all steps. Acquired2026-10-30T10:25:29.594Z, waited2ms; quiet scan8ms, foreign_work_seen=false; duration733504ms. No concurrent Next/DB/browser gate launched. Unique fresh embedded PostgreSQL17.6 cluster, random local port and synthetic credentials, IPv4 loopback, task TMPDIR, database cardalog_test; supplied endpoint explicitly discarded. Harness stops server/removes owned directory in finally. Per-test random schemas/restricted LOGINs avoid fixture cross-talk; database inaccessible to unrelated workers absent generated connection data. Harness disables fsync/synchronous_commit/full_page_writes only for disposable tests: transaction/rollback evidence is NOT power-loss durability evidence.

All steps exit0:
- node_modules/.bin/prisma generate
- node_modules/.bin/eslint . --max-warnings 0
- node_modules/.bin/tsc --noEmit
- node_modules/.bin/tsc -p tsconfig.worker.json
- node_modules/.bin/vitest run --config vitest.config.ts:346 passed,45 files,0 failed/0 skipped
- node_modules/.bin/next build --webpack:44 static pages, production routes emitted
- node dist/worker/index.js:exit0 in33ms, NO-OP STUB ONLY, not daemon/job scheduling acceptance
- node --test tests/lifecycle/key-deadline-checkpoint.mjs:1 passed,0 failed/0 skipped; unchanged SHA256 f14c1662f02c714dcd4873e1de086d325e994abb9a63b6bc9912a3e59d2f4c12. Passing proves ordinary unlink UNSAFE: copied synthetic key still decrypts.
- git diff --check
- CARDALOG_TEST_SUITE=db CARDALOG_DISPOSABLE_DB=1 with harness-provided TEST_DATABASE_URL, node_modules/.bin/vitest run --config vitest.suites.config.ts:602 passed,105 files,0 failed/0 skipped; child601709ms. Includes every tests/db/lifecycle sharing/export/deletion/retention test, schema fresh+seeded upgrade, closed ACL/body/ordinary mutation/B4/social/ingestion regression gates.

No new production behavior authored, so no new integration red-to-green claim. Developer red logs remain deletion-r5-red.log and retention-r2/r3 evidence. Fresh successful combined run replaces diagnostic results; no failed tests removed/weakened. Final staging `git diff --cached --check` returned2 on captured raw log trailing whitespace/CR progress output; raw evidence deliberately preserved byte-for-byte, not normalized. Final non-log staged diff check excludes only *.log and must pass; this is not a test/code exclusion.

## Migration integrity and fresh/upgrade parity

Fresh gate recomputed all24 protected migration hashes from PREREQUISITES.json and verified25 unique migration numbers001–025, no026/duplicate. Complete historical checksums in integration-r3-gates.json.
-022:28512f093ace048641285eb62347779b5f086e332a8e327b9071dcfc53bba1b4
-023:517b14733a8c83b3628754a806c8b6efd9064d8578d82d8bae8cd38a4d4453a8
-024:f40e178b6fa9e31b46ea15b9162a6dce70cc12ca70e855996f14fa542b285ca9
-025:64c92524f60c4f9374e28821f693de88f895a1bb595f8c5a26ecf382341913b9
-function-body-contract-025:22e414e56cf035e89853aa91806d348228b5b712baf4727dfcbbf7bed3649e99
-protected-objects-025:d9798fd1137b233fbf3ee80d65df1ea2ba22f7ff1cc637b63dfaa4192322c9b1

Additional executed `node docs/b8/evidence/check-integration-parity.mjs > docs/b8/evidence/integration-parity.log 2>&1`, exit0 after full gate released; second exclusive gate, quiet164ms/foreign_work_seen=false,3557ms total. Same disposable PG harness; no overlap. Fresh001–025 vs001–024+025 catalogue equality after normalizing schema name:557 columns,411 constraints,126 functions,147 indexes,137 triggers,224 relations,3 namespaces,166 types,21 enum labels,0 default ACL rows. Compares defaults/nullability, bodies/security/search path/owners/ACL, indexes,triggers,views/types;5 sensitivity controls detect and roll back index/default/trigger/table ACL/function ACL drift. Preserves1 synthetic pre-upgrade User row. This is NOT a full production-data upgrade rehearsal: the combined deletion-upgrade test separately seeds terminal business history and compares exact User/Lot/Reservation/Revision/Allocation/Transfer/SaleAllocation/LedgerEntry/MutationReceipt bytes before/after025. Logs retained; parity probe was unexecuted at previous STOP, first executed successfully in this run.

## Requirement coverage and honest capability matrix

| Requirements | Implemented/tested software | NON-SECURITY / blocked boundary |
|---|---|---|
| REQ-006/026 AC-011/012/044/059/060 | Four consent combinations, verified/enabled gating, contact default-off, revocation reread, separate public projection/no-store/noindex; CSV parser/formula safety, five-game SIMPLE omission manifests | PG service/handler and unit tests; actual sharing/export UI/browser integration belongs F4; no vendor decklist compatibility claim |
| REQ-011/021/026 AC-038/042/059/060 | Both pending roles/cleanup, atomic disable/revoke before projection, bounded fenced batches/checkpoints/retries/quarantine, lost ACK/no restamp, reconciliation-only calendar-month completion, counterpart resale/cost/financial correction and both-party deletion; ordinary immutable/admission negatives retained | Synthetic envelope/authority finalization progression is NON_SECURITY_TEST_DOUBLE, NOT encryption/security evidence |
| AC-020/021 cross-cutting privacy/restore | Raw identity/private-chain and restricted-LOGIN ACL tests, current-clock long-transaction cutoff, default read/finalization/launch denial, R2 completed restore revalidation, R3 two-journal committed/rollback/retry | Raw cutoff is access denial only; cannot revoke delivered plaintext or destroy copies. Restore always returns sealed:true; complete current external journal enumeration/traffic-unseal unavailable |
| Retention queues/inventory | Bounded claims/fences/max5/quarantine, fresh authenticated assertions and full manifest matching, backlog bookkeeping, terminal cleanup guard, inventory digest | Real key/envelope/journal/object/backup adapters all default UNAVAILABLE. Doubles prove orchestration only; no actual backup/object expiry or irreversible erasure |
| Exact-deadline destruction / workers-down expiry / backup-copy resistance | NOT ESTABLISHED | BLOCKED P1: human-authorized concrete non-rewindable authority plus disposable integration and independent verification; original t_ea0c16a0 and B8/release remain blocked |
| Physical hourly<=1h / daemon | Function-level software only; actual compiled worker command executed | src/worker/index.ts remains upstream stub; no registered runnable retention daemon, hourly schedule or SLA proof. B0/B9 worker packaging/module-graph resolution remains required |
| Docker / runtime packaging | Dockerfile/Compose/worker commands inspected; Compose config --quiet exit0; .next/standalone/server.js emitted | docker version --format '{{.Server.Version}}' exit1 cannot connect unix:///var/run/docker.sock. Image build/container runtime NOT TESTED/BLOCKED. No daemon install/start or remote substitute |
| CI parity | Nodev26.5.1, unchanged pinned lock cd12ed549751b253f1f35bbf85838956214ca1e44c95c0652788b5f0e5205149; local lint/typecheck/unit/build/DB equivalent steps exercised | .github/workflows/verify.yml invokes full pnpm verify plus image: probe:db/browser/load/image and frozen install/remote execution NOT rerun. No full CI parity or exact-head remote green claim; B9 retains full verification infrastructure ownership |

## Operations, recovery and rollout disposition (not deployment)

Integrator owns disposition here; sole025 schema owner owns any correction. Authorized future sequence: quiesce/fence incompatible previous writers, migrate001–024 to accepted025 under migrator, install exact closed owners/grants/body contracts, verify catalogue/checksums and seeded reconciliation, then enable compatible writers only AFTER independent QA plus separate human publication/release authority. No current B8 final launch while external dependencies unavailable.

Rollback: prefer forward repair through sole025 owner. No down migration/rewind of irreversible projection; an old writer is incompatible with compacted survivor facts. Do not reverse deletion, recreate private chain or reset committed effective_deleted_at/purge_at. Keep service fenced if migration/readiness verification fails. No actual operational rollback or deployment executed.

Backup/restore: repository tests exercise suppression/scrubbing/purge/reconciliation using NON-SECURITY external assertions; not physical backup recovery. Actual encrypted backup/PITR30-day expiry, object versions, nonrewindable journal import, key-copy destruction and network isolation/traffic gate require human-authorized infrastructure and remain BLOCKED/NOT TESTED. Keep restored environment network-denied until complete current authority/journal/inventory and raw reconciliation; current RestoreService exposes no unseal. Do not claim clock checks or toy encrypted fixtures establish this.

## Handoff

QA t_bcf7ecbc must independently detach to final evidence SHA recorded on task, confirm production/test tree equality to1ad084507f238232858ae0f8579981bc7074b154, rerun/adversarially assess combined requirements and report adequacy in /opt/data/cardalog-team/workspace/qa-r4/B8/TEST_REPORT.md. QA must not edit implementation/tests/verify/generated artifacts or developer handoff. Root t_9ddc78e8 only merges exact accepted integration after QA and updates original handoff with QA evidence. Human release gate t_e66cb97e stays blocked/unassigned; no duplicate gate/task/edge created.

This completes local integration phase only, NOT delivery/B8/release acceptance. No main write, push, PR, publication, registry operation, deployment, credentials, paid service or infrastructure installation performed. Prior seven recovered evidence files preserved; run-integration-gates.mjs deliberately updated only accepted ancestry heads/new output name; integration-operations.json deliberately refreshed with same daemon-failure/Compose-success outcome. Raw historical diagnostic logs remain explicitly rejected.
