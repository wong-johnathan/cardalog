# B8 sharing/export recovery — t_aaa2b12f

Bounded recovery under b8-contract-r1; not B8 acceptance or release authorization.

## Exact source and ownership

- Worktree: /opt/data/cardalog-team/implementation/worktrees/b8-sharing-export
- Branch: cardalog/b8-sharing-export
- Start: e641c05d710b73c448e0cc6ef5aeb659a8874009, clean; preserves b39c6483b9700faa7f28ae92fcd52d06e8f3f792.
- Tested regression commit: 7f73292fd176c84da4b9d862f3966d3af8691b91. Verification ran against the exact source/test bytes subsequently committed here. The following handoff commit changes documentation only; its exact SHA is in the Kanban completion metadata.
- Production implementation reused unchanged; no demonstrated behavior defect required correction. Tests were added before verification, with no production behavior change and therefore no new red-to-green implementation claim.
- Changed test files: tests/unit/b8-sharing-regression.test.ts; tests/db/lifecycle/sharing-export.test.ts. Existing mixed lifecycle-boundaries suite unchanged.
- No schema, migration, shared DTO, lifecycle/calendar/key, config, UI or production source changes. All prisma files byte-identical to the start. Sole migration025 owner remains t_a2d9fb0f.

## Inspected interfaces and regression coverage

GET /api/sharing accepts subject_id and surface=profile|inventory; strict separate projections and independent opt-ins. PUT reuses the existing guarded preferences writer, verified session, origin and CSRF boundary. GET /api/export/csv and /api/export/decklist use the same holdings access gate; explicit subject_id always selects public inventory consent even for an owner. Private export requires the exact live owner session.

Existing PostgreSQL coverage rerun: four profile/inventory combinations; default-off contacts; verified guarded mutations under true restricted LOGIN; invalid CSRF and unverified denial; revocation on subsequent reads; owner-session scoping/revocation; direct safe projection inspection with exact allowed inventory fields and no lot/cost/provenance/receipt data; ordinary raw retention access denial. New real PostgreSQL assertions: contact true->false revocation, profile revocation without revoking inventory, and both public projections plus CSV/decklist denied for unverified and disabled users even when both switches remain true.

Existing unit formula-prefix and independent RFC4180 parser roundtrip tests rerun unchanged, including =/+/-/@ and control/whitespace prefixes, quotes, commas, CR/LF. New sharing-only tests cover SIMPLE for MTG, POKEMON, GA, RIFTBOUND and LORCANA, exact omitted item/field manifest, enriched input exclusion, explicit false/missing/nonliteral contact flags, inherited consent rejection and nested contact rejection.

No application content cache exists: each query reads current consent/access in its SQL snapshot; the cached runtime object is only a database pool. Responses/downloads use private,no-store,max-age=0, Vary Cookie, noindex/nofollow and nosniff. Route modules are force-dynamic; successful build emitted all three dynamic routes. Header assertions were rerun in HTTP and runtime tests. Robots directives are not authorization.

UI inspection found only starter app/page.tsx and app/layout.tsx, no sharing/export production pages. No UI work performed: F4 remains the assigned integration seam per plan.

## Actual fresh execution

No pnpm executable resolved. Copied already-installed pinned node_modules from preserved b8-lifecycle into this worktree (not a shared symlink); both pnpm locks SHA256 cd12ed549751b253f1f35bbf85838956214ca1e44c95c0652788b5f0e5205149. No package/infrastructure installation. Generated client/build output local and ignored.

Command: node .verification/sharing-gates.mjs > .verification/sharing-gates.log 2>&1 — exit0, first deliberate verification attempt. Wrapper preserved in explicit task workspace, uses existing withSuiteGate + waitForQuietWindow + runChild + withDisposablePostgres; no gate bypass. Gate acquired 2026-10-29T18:23:31.415Z, waited28ms; quiet76ms, foreign_work_seen=false; held120877ms. Disposable loopback PostgreSQL server_version_num=170006; per-test isolated fixture databases, existing restricted-LOGIN auth fixture. No skipped DB opt-in.

Every child exit0:

| Command | Result |
| --- | --- |
| node docs/b8/verify-prerequisites.mjs | All24 accepted-source migration bytes match; prerequisite ancestry/order PASS; accepted B7 test-only head still for integrator to merge |
| node_modules/.bin/eslint . --max-warnings 0 | PASS |
| node_modules/.bin/prisma generate | PASS, Prisma7.10.1 |
| node_modules/.bin/tsc --noEmit | PASS |
| node_modules/.bin/tsc -p tsconfig.worker.json | PASS |
| node_modules/.bin/vitest run --config vitest.config.ts | 278/278,40 files,0 failed,0 skipped; new sharing file11/11 |
| node_modules/.bin/vitest run --config vitest.suites.config.ts tests/db/lifecycle/sharing-export.test.ts tests/db/lifecycle/sharing-runtime.test.ts | CARDALOG_TEST_SUITE=db, disposable TEST_DATABASE_URL;4/4,2 files,0 failed,0 skipped |
| node_modules/.bin/next build --webpack | PASS,43 static pages plus dynamic API routes |
| git diff --check | PASS |

Additional git diff --exit-code e641c05d710b73c448e0cc6ef5aeb659a8874009 -- prisma src app tests/unit/lifecycle-boundaries.test.ts — exit0. Initial multi-file edit attempt was rejected atomically for ambiguous context, then narrowed and applied; no behavior/test execution failure hidden. Unit run-child negative test intentionally logs ENOENT and passes its failure-handling assertion.

Durable raw evidence in this explicit worktree:

- .verification/sharing-gates.log SHA256 455126d7312093a523d49bda3e40dc1695f96c5e04efcafe1304622806023a00
- .verification/sharing-gates.json SHA256 f5e944cb382af8ea9527f4f72e7c0130ae52c68c0937a7e4631839e8f4d86c34
- .verification/sharing-gates.mjs SHA256 5e81bee19eea1e1a5eae8bbff13e2ff4b2add0ce4c177d793546d4554af3ff64

## Export omissions / compatibility

CSV fixed columns: variant_id,game,name,set_code,collector_number,finish,language,condition,quantity. Quantity aggregates remaining lots by variant/condition. No owner cost/basis, lot IDs, provenance, history, finance, contacts or protected evidence. Formula neutralization deliberately prefixes dangerous string cells with apostrophe, so those cells are not byte-identical to their unsafe input.

SIMPLE decklist is quantity plus English name, wrapped in JSON attachment with game,format,text,omissions,omitted_fields. It is not an asserted vendor/tournament format. Other-game rows report OTHER_GAME; blank/control-character names report UNREPRESENTABLE_NAME. Printing, finish, language and condition are explicitly omitted. The same finance/contact/protected-evidence exclusions apply. No third-party import compatibility tested.

## Status matrix and remaining obligations

| Obligation | Status |
| --- | --- |
| Four opt-ins, safe projections, contact-off/revocation, verified/disabled gates, no-store/noindex | IMPLEMENTED in preserved b39; fresh unit + actual PG regression PASS |
| Formula-safe ordinary CSV, all-five-game SIMPLE omissions | IMPLEMENTED; fresh unit/parser/HTTP/PG PASS |
| Newly added tests | Regression-only synthetic identities/holdings; real SQL/LOGIN execution, not a fabricated external response |
| Cryptography / NON-SECURITY | No security double or encryption implementation added; tests do not prove destruction/expiry |
| Deletion025/state machine, retention/restore/journal, backup/object cleanup | Separate downstream owners; NOT TESTED by this sharing slice |
| Exact-deadline irreversible key destruction, workers-down execution, backup-copy resistance | BLOCKED external capability, unchanged; original t_ea0c16a0 and B8/release not accepted |
| Full combined DB gate, fresh/upgrade025, independent QA | Downstream integration t_7cca9506 then QA t_bcf7ecbc; focused4-test DB run is not full-suite acceptance |
| Browser/HTML UI, built-server HTTP, Docker/image, external infrastructure/CI | NOT TESTED here; UI and integrator obligations unchanged |

No unresolved behavior defect demonstrated in this owned slice. Completion releases downstream work only; dependency completion does not merge these commits. No main write, push, PR, deployment, credential change, paid service or external publication authorized/performed.
