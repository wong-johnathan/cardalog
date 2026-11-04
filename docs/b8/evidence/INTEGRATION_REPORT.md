# B8 integration R7 — fresh software candidate for independent QA

Task cardalog/t_7cca9506. Branch cardalog/b8-slice-integration; isolated worktree /opt/data/cardalog-team/implementation/worktrees/b8-slice-integration.

Tested source SHA: 175087b8831837fa40735b81d5624cff0aabbaf6, with production/test tree equal to merge c3729fbbc69af89ac36102b394821402cc72572a. Final documentation/evidence-only SHA is recorded in the Kanban completion and /opt/data/cardalog-team/workspace/handoffs/B8-INDEPENDENT-SLICES.md. QA must detach to that exact final SHA and verify equality to this tested source for prisma/src/app/tests/package/lock/Docker/Compose/CI. No production behavior, migration or test assertion was edited by this integration run.

This completes local integration verification only. Independent QA is still required. Original t_ea0c16a0, external G02-X01, B8 and release remain BLOCKED. The rejected prior integration87767c33b8a91d3d637c2b6aa740c8d678205077 is not retrospectively accepted.

## Authority and exact integration

Read original approved PRD r0.4, technical/data design, contracts/B8.md, handoffs/B8.md, docs/b8/TASK_PLAN.md and IMPLEMENTATION_CONTRACT.md together with the accepted g02-key-access-r1 overlay. Recomputed hashes:

- PRD: e4413ade84d61b0e0484b0cd36df77d3547d2a8c70436d3f36847cd44978da3c.
- TECHNICAL_DESIGN: 943922ebab6c073e32c7ba871e974901dfd14bb7d9c83886355830abfe578a1c.
- Historical DATA_DESIGN preserved source-before: 3cc8d04bccfb5a982b9afe5bf9357e2e79f1555df74429c45007eac7d2388cae. Its amended planning copy is not silently claimed to have this historical hash.
- Accepted G02 addendum: 33cc0d6f0b194e1960436c3cf2ea858636e9220510706a1169966d3b4289b3e4; manifest7138314c710db7ac1f214a2981dd2d3e0092aed2cfe1d53df43a8d1f49825c9e; independent acceptance on t_e48c1a37.

Coordinator explicitly released retention HOLD after independent acceptance of exact69ad6f76ba842e984d926a3b92439656745531cc/sourcef1052131fe20f31bd07ae7110b95c7467ab4d3d1. Sole0253d25769bfc1d65d0c28d17aa7faf1cf18e5151dc/source d50649ad15814a1451a75e5758ad1f6e248448fd was independently accepted upstream. Developer completion alone was not used as approval.

Ancestry/merge evidence:

1. Accepted B7 test-only8aae5dbc5709bdbfcc4847853ffdc9ef562336e3 and sharing9fa90553cd760fc087fff821569b21e996048eee were already ancestors, explicitly checked before merges and in gate. Their original first-parent integrations2982d77 then89c9497 are preserved. B5/B6 and baseline b39/e641c05/5d3b5e95 ancestry remain, not remerged.
2. `git merge --no-ff 3d25769bfc1d65d0c28d17aa7faf1cf18e5151dc` -> ba674bf6396a729e362b91e76d053e4be38d691e.
3. `git merge --no-ff 69ad6f76ba842e984d926a3b92439656745531cc` -> c3729fbbc69af89ac36102b394821402cc72572a.
4. Both merges exit0 without conflicts. Source/evidence harness commit175087b pins the four accepted heads and fresh output names. All prisma bytes equal accepted sole025 head. No second schema writer or migration026.

Rejected5ef272a/run1042,87767c33 and rejected retention f52f93f/5e1dfea remain historical rejected candidates, although corrected descendants necessarily preserve them in ancestry. No standalone merge of a rejected input was performed. Previous integration-r3, integration-gates and superseded diagnostic logs remain untouched; previous report is recoverable at87767c33:docs/b8/evidence/INTEGRATION_REPORT.md, explicitly historical/rejected.

Readback confirms role-private condition/accepted cost/provenance/ledger/correction minimum is extracted before sources are removed; sequential participant cleanup seals the available COMPACTED owner truth, never reconstructs a deleted private chain. Current SQL cutoff requires matching committed deadlines and current clock after locks, admits only canonical audited ciphertext shape and has real LOGIN/raw/COPY/internal-role negatives. Retention now persists failed clock observations, redacts complete dependency errors, makes an owned native plaintext copy and uses non-throwing best-effort intrinsic wipes. No claim of JS cryptographic erasure or real key authority follows. Existing restore and multi-JOURNAL recovery fixes survive. Detailed G01–G05/K01–K09/X01 mapping: INTEGRATION_R7_REQUIREMENTS.md.

## Fresh executed gates

Command: `node docs/b8/evidence/run-integration-r7.mjs > docs/b8/evidence/integration-r7-gates.log 2>&1`, exit0. JSON: integration-r7-gates.json. All eleven child steps exit0:

| Command | Actual result |
|---|---|
| node_modules/.bin/prisma generate | PASS |
| node_modules/.bin/eslint . --max-warnings 0 | PASS |
| node_modules/.bin/tsc --noEmit | PASS |
| node_modules/.bin/tsc -p tsconfig.worker.json | PASS |
| node_modules/.bin/vitest run --config vitest.config.ts |387 tests/47 files,0 failures/0 skips |
| node_modules/.bin/next build --webpack | PASS,44 static pages; API routes and standalone server emitted |
| node dist/worker/index.js | exit0,35ms; NO-OP STUB ONLY, not runnable-daemon/SLA evidence |
| node --test tests/lifecycle/key-deadline-checkpoint.mjs |1 passed,0 failed/skipped; copied synthetic AES key still decrypts after unlink: UNSAFE candidate confirmed |
| git diff --check | PASS |
| node_modules/.bin/vitest run --config vitest.suites.config.ts tests/db/lifecycle |101 tests/22 files,0 failures/0 skips;134738ms child |
| node_modules/.bin/vitest run --config vitest.suites.config.ts |645 tests/110 files,0 failures/0 skips;663750ms child; lifecycle subset included again, not additional unique coverage |

DB children receive CARDALOG_TEST_SUITE=db/CARDALOG_DISPOSABLE_DB=1 and synthetic harness-only TEST_DATABASE_URL. One shared exclusive kernel flock /opt/data/cardalog-team/implementation/.cardalog-suite.lock held continuously from2026-11-04T16:59:14.112Z; acquired3ms, quiet scan12ms, foreign_work_seen=false; total949627ms. No heavy DB/Next/browser operation was started concurrently. Existing harness creates a fresh unique embedded PostgreSQL17.6 cluster in task TMPDIR with random loopback port and synthetic credential, creates cardalog_test, probes actual170006, then stops/removes owned storage in finally. Supplied endpoints are discarded, per-test UUID schemas/restricted LOGINs isolate fixture ownership; two test workers are suite-controlled, not foreign fixture users. Disposable fsync/synchronous_commit/full_page_writes are off: transaction rollback/lost-ACK evidence is NOT power-loss durability proof.

Fresh suite includes both pending roles/unfinished cleanup, disable/revoke ordering, all original/compacted minimum states,101-root bounded checkpoint/crash/resume, dependent/row/byte limits and cumulative max5 replay, microsecond UTC/non-UTC calendar/lost-ACK/no-restamp, survivor resale/cost/financial correction, both deletion orders, restricted raw privacy, default finalization/read/launch denial, sealed restore/raw resurrection rejection, two-JOURNAL committed/rolled-back retry, sharing four-state/contact/default/revocation and export parser/formula/omission regressions, plus B4/social/ingestion/schema/ACL/body drift regressions.

Revised K04 observed0 rows/0 socket bytes before Sync, then1 ciphertext-only row/291 bytes after independent DB cutoff; all NEW late SQL reads/audits deny. Synthetic01 is NON-SECURITY; the original old-contract RED test/archive remains unchanged and is not counted as a newly passing old assertion.

Additional commands: node --check new/updated evidence scripts; final ESLint on run-integration-r7.mjs/check-integration-parity.mjs/probe-integration-r7-operations.mjs/audit-integration-r7.mjs; audit-integration-r7.mjs parsed exact test totals/zero skips, verified hashes and source equality; tested-source diff; all final exits0. The added audit script's initial standalone ESLint exited1 for an unused eslint-disable comment; removing that comment fixed it, final targeted lint/audit exit0. This did not change the tested implementation/tests. Initial context extraction via Python -c was policy-refused and jq was absent; a file-backed Python reader ran instead. No policy changes, dependency install or fabricated output. No deliberate repair/retry of production/test behavior was needed in this run.

## Migration integrity and upgrade/recovery evidence

All24 migrations001–024 recomputed byte-identical to PREREQUISITES.json;25 unique numbers/no026. Complete historical inventory in integration-r7-gates.json. Exact SHA256:

-02228512f093ace048641285eb62347779b5f086e332a8e327b9071dcfc53bba1b4.
-023517b14733a8c83b3628754a806c8b6efd9064d8578d82d8bae8cd38a4d4453a8.
-024f40e178b6fa9e31b46ea15b9162a6dce70cc12ca70e855996f14fa542b285ca9.
-025710eb814a55e153df202416caf40ffbd7a7d1b5938138e85c102d4ebda1adad0.
-function-body-contract-02583d6a49ee7623f5e37a9d711d21514be5a1d1addf54a5d504b7500510e43de44.
-protected-objects-025d9798fd1137b233fbf3ee80d65df1ea2ba22f7ff1cc637b63dfaa4192322c9b1.
-negative copied-key testf14c1662f02c714dcd4873e1de086d325e994abb9a63b6bc9912a3e59d2f4c12.

`B8_PARITY_OUTPUT=docs/b8/evidence/integration-r7-parity.json node docs/b8/evidence/check-integration-parity.mjs`, exit0, after combined gate released, separate exclusive quiet window. Only evidence output-path parameter was added; SQL/assertions unchanged. Gate2947ms, quiet144ms/foreign_work_seen=false. Fresh001–025 catalogue equals001–024+025 across10 surfaces:557 columns,411 constraints,127 functions,147 indexes,137 triggers,224 relations,3 namespaces,166 types,21 enum labels,0 default ACL rows. Five sensitivity controls detect/roll back index/default/trigger/table ACL/function ACL drift; one synthetic pre-upgrade User preserved. Separately `seeded001–024 upgrade to025 preserves terminal business bytes and installs closed entries` passes inside both PG suites, comparing exact User/Lot/Reservation/Revision/Allocation/Transfer/SaleAllocation/Ledger/Receipt bytes. This is not a production-sized upgrade/physical backup rehearsal or applied025 checksum rewrite.

## Capability and requirement status matrix

| Obligation | Status |
|---|---|
| REQ-006/026 AC-011/012/044/059/060 sharing/export | IMPLEMENTED/TESTED service/handler+unit: four consents, verified/enabled/contact gating, revocation/no-store/noindex, CSV formula+RFC4180, five-game SIMPLE omission manifests; no vendor format compatibility claim |
| REQ-011/021/026 AC-020/021/038/042/059/060 lifecycle | IMPLEMENTED/TESTED software with real PG: bounded fenced atomic compaction/minimum/replay/calendar/raw ACL and counterpart business preservation; success envelope/key/journal cases NON-SECURITY |
| Revised G02 K01–K09 | SQL/wrapper portions tested as mapped in INTEGRATION_R7_REQUIREMENTS.md. Actual authenticated key/decrypt service/current authoritative clock/identity/network ACL/crypto usability NOT implemented/proven; no complete security PASS |
| Default launch/read/finalization/restore | Fail-closed tests PASS; all real dependencies UNAVAILABLE; doubles cannot pass launch; restore always sealed |
| Exact-deadline irreversible destruction, workers-down external execution, backup-copy resistance / G02-X01 | NOT ESTABLISHED/BLOCKED P1; concrete separately authorized non-rewindable authority plus disposable independent execution required. Original t_ea0c16a0, B8/release unchanged |
| G04 listening-route/browser/HTML/download/cache end-to-end | NOT TESTED/NOT WAIVED; existing F4 production UI, QA independent rendered/HTTP adequacy and B9 full harness ownership retained. Passing service/header/parser tests and Next build are not browser evidence |
| G05 worker/hourly<=1h cleanup | Compiled stub command executed only; runnable daemon/scheduling/SLA NOT ESTABLISHED. Existing B0/B9 module graph/packaging ownership; no daemon invented here |
| Docker packaging | Fresh docker version --format '{{.Server.Version}}' exit1: cannot connect unix:///var/run/docker.sock. Compose config --quiet exit0; standalone server emitted. Image build/container commands BLOCKED/NOT TESTED. No daemon installation/start/socket workaround |
| CI parity | Nodev26.5.1, unchanged pinned lockcd12ed549751b253f1f35bbf85838956214ca1e44c95c0652788b5f0e5205149; local lint/types/unit/build/DB equivalents executed. verify.yml full pnpm verify additionally requires probe:db/browser/load and image job/frozen install; not run. No full CI parity or exact-head remote green claim |
| Backup/restore/rollback | Software sealed suppression/compaction/expiry bookkeeping tested with NON-SECURITY adapters; actual encrypted physical backup/PITR/30-day object/journal expiry/current-authority import/network unseal/operational rollback NOT TESTED/BLOCKED |
| Independent QA / human release | QA t_bcf7ecbc consumes fresh final exact candidate after this phase completes, independently reports defects/adequacy without repairs. Existing gate t_e66cb97e read back blocked/unassigned, already linked; no gate completed/unblocked |

## Operational disposition, not deployment

Lead owns this disposition; sole025 corrections return only to t_a2d9fb0f. Future separately authorized cutover must fence/quiesce incompatible old writers, apply accepted001–024→025 via migrator, install exact closed owners/grants/body contracts and verify seeded/raw reconciliation before compatible writer enablement. Migration precedes writer enablement, never a mixed writer bypass. External readiness must still prevent final B8 launch. No production or applied migration was altered.

Forward repair is preferred. Do not down-migrate irreversible compaction, resurrect deleted identity/private chain/credentials, rewind deadlines or re-enable an incompatible old writer. Failed verification stays fenced/sealed. Restores remain network-denied until current independently non-rewindable journal/key state is imported FIRST, deletion scrub/purge/reconciliation completes and separately verified authorization permits traffic; current RestoreService has no unseal path. Physical backup/restore/RPO/RTO, storage version expiry, external key-copy resistance and operational rollback must be exercised later under explicit infrastructure authority, not inferred from unit/PG doubles.

## Handoff and preserved boundaries

Detailed K01–K09/X01 and G01–G05 map is committed in INTEGRATION_R7_REQUIREMENTS.md. Existing QA must rerun/adversarially assess actual envelope content, sequential deletion, cutoff/role/wait/replay/cleanup and response/cache boundaries at the exact final candidate, writing /opt/data/cardalog-team/workspace/qa-r4/B8/TEST_REPORT.md without modifying implementation/tests/generated/verify/developer evidence. Root t_9ddc78e8 must wait for that independent verdict before treating025 as accepted continuation input; F3/migration026 is not released here.

No new cards/edges, paid service, infrastructure/dependency install, credential/HBA/network change, main write, push, PR, remote publication, image registry action, deployment or human approval occurred. Raw historical/current logs are retained byte-for-byte. Final all-file staged diff check exited2 solely on raw Next progress/Prisma stdout trailing whitespace in integration-r7-gates.log; non-log staged check exited0. No evidence was normalized to hide that result. Integration phase completion is not project delivery, full security acceptance or B8/release approval.
