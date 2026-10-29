# B6 QA repair evidence ledger

Source: `/opt/data/cardalog-team/workspace/qa-r4/B6/TEST_REPORT.md` at failed SHA `2724948040402a33905e483a81bec9012db602b9`.

This ledger is incremental. A listed test is evidence only after its recorded command passes at the repair SHA.

| Request | Current repair evidence | Status / remaining work |
|---|---|---|
| T01 route identity/oracle/report scope | `tests/db/social/report-route.test.ts`: exact exported `POST /api/reports` and `GET /api/reports` routes with real restricted-role sessions; anonymous/cross-site refusal; stranger and operator existing-vs-nonexistent private-message response equivalence; zero refused-request reports, receipts, message or conversation effects; buyer/seller participant success and replay; unchanged LISTING/USER scope; operator queue readback. | Implemented at `eef8f817b9589dedcfe7bd989a4fd337bf1c2ef2`. Existing inaccessible and nonexistent MESSAGE IDs both return the same `404 NOT_FOUND` response contract. |
| T02 ACK ordering/system identity/cross-user/cross-thread/two-connection races | `tests/db/social/read-route.test.ts`, `read-race.test.ts`, strengthened `service.test.ts`, and `tests/unit/social/read-contract.test.ts`: real-cookie ACK ordering/refusal matrix, SYSTEM origin/identity, microsecond/tie ordering and six forced two-connection interleavings. | B6-QA-01/02/09 implemented at `6cf18aa1ec4fd2e5085864376c1898f0b73aaa23`; focused DB regression 27/27 and contract unit tests 10/10, no skips. |
| T03 enquiry new-key/parallel dedupe and send replay/lost ACK | — | Remaining child task; migration 024 contract changes may be extended only under the lead authorization. |
| T04 report→disable→bounded B4 cleanup→confirm race and completed evidence | `tests/db/social/disable-cleanup.test.ts`: future-due seller/buyer handover, restricted-role denial, partial rollback/resume, completed-row preservation, stable duplicate sweep, and forced two-connection disable/confirm winner orders. | Implemented on task `t_36138e53`; exact commit SHA is recorded in the task handoff. |
| T05 moderation same-key recovery/fault atomicity/target bounds | — | Remaining child task. |
| T06 real logs, alias/cycle/social redaction, export/AI closed boundary | `tests/db/social/privacy-route.test.ts`; `tests/unit/privacy/social-boundary.test.ts`, `social-errors.test.ts`, `social-egress.test.ts`; captured commands/logs in `handoffs/T06-*.log`. | B6-QA-04 implemented at `34f658daba23611ae7e272acc918d0a258b416f7`; 31/31 focused unit and 28/28 focused PostgreSQL regression tests, no skips. Closed B6 dependency/sink inventory, not a delivered export/AI consumer or JS sandbox. |
| T07 review duplicate/pending/aggregate and escaping | — | Backend portion remaining child task; actual rendering/escaping remains F3-owned as QA specified. |

## T04 implementation contract

Migration `202610280024_disable_cleanup_handover` (authorized forward migration; 001–023 immutable) extends only the approved handover seam:

- the existing moderation `User` admission trigger derives the disabled subject from the locked report target and atomically issues capability only to logins registered for `DueDisabledCleanup.v1` / `DISABLE_CLEANUP`;
- B4's existing `enter_cleanup_v1` remains the sole cancellation/stock-release recipe;
- `runDueTransfers` includes future-due PENDING reservations involving a disabled party, in its existing 100-row bound;
- `finish_cleanup_handover_v1(100)` is a restricted SECURITY DEFINER completion helper. It locks each disabled subject and consumes only the caller's capability after proving no affected PENDING reservation remains; partial sweeps retain resumable authority.

## Commands/results

### T01

- Harness attempt: `CARDALOG_DISPOSABLE_DB=1 node scripts/run-suite.mjs db tests/db/social/report-route.test.ts` — exit 1 before test collection because the exact route's `@/server` import was not resolved by the DB Vitest runner. The B6 route was changed to the equivalent relative production import used by other exact-route DB tests; this is harness evidence, not the behavioral RED.
- RED: `CARDALOG_DISPOSABLE_DB=1 node scripts/run-suite.mjs db tests/db/social/report-route.test.ts` — exit 1; the stranger's existing private-message report returned `200` with an OPEN report while the nonexistent ID returned `404`, reproducing B6-QA-06 through the exact exported route and real sessions.
- GREEN: same focused command — exit 0; 1 passed in 1 file, 0 failed/0 skipped.
- Focused regression: `CARDALOG_DISPOSABLE_DB=1 node scripts/run-suite.mjs db tests/db/social/report-route.test.ts tests/db/social/service.test.ts` — exit 0; 10 passed in 2 files, 0 failed/0 skipped.
- Static: `node_modules/.bin/tsc --noEmit` — exit 0. Targeted ESLint over the four T01 TypeScript files with `--max-warnings 0` — exit 0. `git diff --check` — exit 0.
- No migration or schema change was required or made. The guarded report transaction still uses its single transaction client; MESSAGE discovery now authorizes the target through its conversation participant relation before admission/mutation.

### T04

- RED attempt: `CARDALOG_DISPOSABLE_DB=1 node scripts/run-suite.mjs db tests/db/social/disable-cleanup.test.ts` — exit 1, 2/2 failed at the then-new migration's closed source assertion (`024 auth admit source mismatch`), confirming the repair was not installed. The assertion was corrected before the GREEN runs below.
- Two subsequent focused attempts were BLOCKED before test execution by the shared exclusive suite gate's bounded 120-second acquisition. These are contention outcomes, not product failures.
- GREEN: `CARDALOG_DISPOSABLE_DB=1 node scripts/run-suite.mjs db tests/db/social/disable-cleanup.test.ts tests/db/transactions/function-body-drift.test.ts tests/db/transactions/admission-installation.test.ts tests/db/transactions/closure-inventory.test.ts` — exit 0; 10 passed in 4 files, 0 failed/0 skipped. This executes migration 024, exact function-body hashes, closed ACL/inventory checks, seller/buyer future-due cleanup, partial resume, completed evidence, and both controlled race orders.
- B4 regression: `CARDALOG_DISPOSABLE_DB=1 node scripts/run-suite.mjs db tests/db/deals/service.test.ts` — exit 0; 64 passed in 1 file, 0 failed/0 skipped. Includes due-worker behavior, seller/buyer cleanup barriers, stock/pin invariants, failure/restart bounds, and existing confirm race coverage.
- Final T04 suite after adding atomic handover rollback and exact counterpart StockVersion assertions: `CARDALOG_DISPOSABLE_DB=1 node scripts/run-suite.mjs db tests/db/social/disable-cleanup.test.ts` — exit 0; 7 passed in 1 file, 0 failed/0 skipped.
- Static: `node_modules/.bin/tsc --noEmit` — exit 0. Targeted ESLint over all changed TypeScript files with `--max-warnings 0` — exit 0. `git diff --check` — exit 0.

## T02 contract and implementation

Task `t_e958a786`, starting clean HEAD `a5306de0b0058f088ad503cb331f389488acaddf`; implementation commit `6cf18aa1ec4fd2e5085864376c1898f0b73aaa23`.

Contract sources inspected before implementation (approved files remain read-only):

- `/opt/data/cardalog-team/workspace/approvals/PRD_r0.4.md:91`, AC-029: new other-party message/system event; badge excludes own/read messages, one thread cannot clear another, concurrent later messages remain unread, list/thread agree.
- `/opt/data/cardalog-team/workspace/contracts/B6.md:4`: read watermark covers only displayed other-party events; no cross-thread/user resets.
- `/opt/data/cardalog-team/workspace/UI_SPEC.md:121`, C17: read boundary includes displayed other-party events, new arrivals remain unread.
- The existing `MessagesService.enquire` is the only B6 SYSTEM producer: the buyer creates the enquiry, the event has NULL sender, and the creator gets an automatic initial watermark. Thus this existing enquiry event is other-party content for the seller, not its buyer-originator. Both unread queries and ACK eligibility now apply this rule. There is no delivered generic account-notice/system-event producer or new event type here; extending SYSTEM provenance for future producers is not claimed.

ACK input is a displayed message ID, not a timestamp or caller-supplied owner. The guarded transaction resolves that ID within the authorized conversation, rejects own TEXT and own enquiry SYSTEM events, and compares authoritative PostgreSQL `(created_at, id)` tuples without losing microseconds through JavaScript Date. Stale/new-key duplicate ACKs retain the current marker via a same-value guarded UPDATE (required to retain the existing effect/seal contract). Matching receipt replay remains mutation-free. Identity is session-derived. The candidate bounds the watermark; we do not substitute the latest message at ACK processing time.

No migration/schema/provisioning/kernel changes were needed or made. `git diff --exit-code a5306de0b0058f088ad503cb331f389488acaddf -- prisma` passed after the implementation commit. All production writes still use `executeGuarded` and its single checked-out transaction client. The read route import was changed to an equivalent relative path so the exact exported route is executable in the existing DB runner, as for T01.

### T02 commands and outcomes

- RED: `CARDALOG_DISPOSABLE_DB=1 node scripts/run-suite.mjs db tests/db/social/read-route.test.ts` — exit 1, 2/2 failed: old ACK replaces the newer marker; seller's SYSTEM unread is 0 instead of 1.
- Intermediate run after QA-01/02 implementation — ordering matrix passed; SYSTEM ACK returned 503 because the test's second fixture reused the prior module's cached runtime. Tests now reset modules per fixture (no auth/service mocks). A bounded gate attempt then exited 2 before tests after 120s of contention.
- Next focused route run — exit 1, ordering matrix passed and deterministic emitted SYSTEM ID `f9c214df-fb86-8012-2414-b7c203ff0b4c` returned 422 instead of 200, isolating QA-09. MarkRead now uses the same raw PostgreSQL UUID validator as Message output.
- Intermediate four-file DB regression — 17/18 passed, including both route tests and all six forced races. The sole failure was the old service test expecting one seller unread event while AC-029 requires two (enquiry SYSTEM + buyer TEXT). Updated that exact expectation to 2 and strengthened the test to actually call `read()` for both parties and assert both final counts are 0; no assertion removed or deadline widened.
- A second bounded gate contention attempt exited 2 at 120s before tests. No foreign process was stopped, no gate bypassed, and no product timeout changed.
- GREEN final focused regression: `CARDALOG_DISPOSABLE_DB=1 node scripts/run-suite.mjs db tests/db/social/read-route.test.ts tests/db/social/read-race.test.ts tests/db/social/service.test.ts tests/db/social/report-route.test.ts tests/db/social/disable-cleanup.test.ts` — exit 0, 27 passed in 5 files, 0 failed/0 skipped. Verified quiet window, actual disposable PostgreSQL 170006, runner 24.38s. Preserves T01 and T04 repairs.
- `node_modules/.bin/vitest run --config vitest.config.ts tests/unit/social/read-contract.test.ts` — exit 0, 10 passed, 0 failed/0 skipped: emitted non-RFC identity round-trip, exact token preservation, malformed IDs and rejected owner/timestamp authority.
- `node_modules/.bin/tsc --noEmit` — final exit 0. Earlier run found three unchecked array accesses in the new test; corrected non-null assertions after asserted fixture cardinality.
- `node_modules/.bin/eslint src/server/messages/service.ts src/contracts/social.ts app/api/messages/read/route.ts tests/db/social/read-route.test.ts tests/db/social/read-race.test.ts tests/db/social/service.test.ts tests/unit/social/read-contract.test.ts --max-warnings 0` — exit 0.
- `git diff --check` — exit 0.

### T02 test boundaries and remaining work

The exact exported READ Route Handler runs with real hashed session cookies and a provisioned restricted DB login. Cross-user/thread, absent IDs, anonymous ACKs, forged owner/time, own TEXT/SYSTEM, reordered/same-key/new-key duplicate ACKs, unrelated marker preservation and list/thread counts are checked. Deterministic SYSTEM identity and timestamp precision cases use migrator-only fixture edits with admission restored before all runtime operations; no production bypass is introduced.

Six controlled races use distinct checked-out PostgreSQL connections, pause only after a real guarded winner write, and assert the winner actually blocks the other backend via `pg_blocking_pids` before release. Both ACK/send winner orders for TEXT and SYSTEM and both old/new ACK winner orders pass; duplicate ACKs leave the later send unread. Two additional tests cover equal timestamp UUID tie-breaking and one-microsecond ordering that JS Date cannot distinguish.

Focused tests only as assigned; full build, whole-project suites, listening HTTP/browser/UI visibility, independent QA and exact-head remote CI are NOT TESTED here. ACKs are the frontend's display acknowledgement; backend verifies event eligibility/identity/order but does not attest pixels or prove a human read them. F3 owns actual rendering/escaping/display journeys. T03/T05/T06/T07 remain on the existing downstream cards; B6 overall acceptance is not claimed.

## T06 redaction, logging and closed outbound boundary

Task `t_61aca09e`; preceding committed state `5395b6ec0a886c847952b1095b99c7443013a5a7`; implementation and captured test evidence commit `34f658daba23611ae7e272acc918d0a258b416f7`.

Recovered the interrupted run's four production edits, four new test files and `T06-focused-db.log` without discarding work. Re-read the B6 QA report and original B2V-03 evidence (`workspace/handoffs/B2-VERIFY-702ef19/VERIFICATION.md:58–71`): returning original objects on repeated visits leaked credentials; the later fix replaced repeats/cycles with `[REDACTED]` and closed the logger vocabulary. That fix is retained. Social `body`, `reason` and `reference_text` now join generic sensitive key hints. Logger scalar slots now enforce runtime types: string identifiers, finite nonnegative duration, and closed outcome values; unsupported objects/arrays/errors/BigInt/toJSON hooks are replaced with the marker, never serialized. Unknown fields and free-form events remain refused by the existing contract. Generic redaction is keyed defense-in-depth, not a content classifier or authorization substitute; arbitrary confidential strings deliberately mislabeled as identifier strings are not detected.

The SEND and REFERENCE route imports use equivalent relative production paths, matching earlier exact-route tests, so the existing DB runner can execute the actual exported handlers. No migration, schema, provisioning, dependency, kernel or service-write changes. The guarded transaction and single-client paths are untouched.

### T06 executed commands/results

- RED reconstruction: temporarily removed only the recovered redactor/logger implementation changes (restoring preceding behavior), then ran `node_modules/.bin/vitest run --config vitest.config.ts tests/unit/privacy/social-boundary.test.ts` — exit 1, 6/6 failed. First-occurrence social fields survived generic serialization; actual logger sink lines at all four levels contained the synthetic social sentinels; BigInt caused JSON serialization failure. `handoffs/T06-red-unit.log` preserves the failures. Reapplied the repair immediately, with no weakened test assertions.
- GREEN: `node_modules/.bin/vitest run --config vitest.config.ts tests/unit/privacy/redact.test.ts tests/unit/privacy/logger.test.ts tests/unit/privacy/social-boundary.test.ts tests/unit/privacy/social-errors.test.ts tests/unit/privacy/social-egress.test.ts` — exit 0, 31 passed in 5 files, 0 failed/0 skipped. Evidence: `handoffs/T06-green-unit.log`.
- Focused PostgreSQL regression: `CARDALOG_DISPOSABLE_DB=1 node scripts/run-suite.mjs db tests/db/social/privacy-route.test.ts tests/db/social/read-route.test.ts tests/db/social/read-race.test.ts tests/db/social/service.test.ts tests/db/social/report-route.test.ts tests/db/social/disable-cleanup.test.ts` — exit 0, 28 passed in 6 files, 0 failed/0 skipped. Evidence: `handoffs/T06-resumed-db.log`; exclusive gate acquired in 57ms, quiet window verified with no foreign heavy work, actual disposable PostgreSQL 170006. Includes all earlier T01/T02/T04 regression tests. The interrupted run's earlier 28/28 result is retained separately in `T06-focused-db.log`; it is not substituted for this rerun.
- `node_modules/.bin/tsc --noEmit` — exit 0. Targeted `node_modules/.bin/eslint` over the eight changed TypeScript files with `--max-warnings 0` — exit 0. `git diff --check` and `git diff --exit-code 5395b6ec0a886c847952b1095b99c7443013a5a7 -- prisma` — exit 0. An earlier grouped static-command wrapper was blocked by the terminal security scanner before execution; the simple direct command above executed successfully without changing security settings.

### T06 actual captured lines and tested paths

`privacy-route.test.ts` invokes exact SEND/REPORT/REFERENCE handlers with real hashed session cookies and restricted runtime PostgreSQL. It checks success and replay, unauthenticated refusal, strict validation, changed-payload conflict, missing-thread refusal, and actual DB permission failure (fixture-only Session SELECT revoked/restored). Authorized response DTOs intentionally contain the requested content; response headers and generic error DTOs do not. One TEXT, Report and Reference remain after replay/refusal/faults. Console capture is positively controlled and all five console methods are observed; these are in-process handlers, not listening Next/access logs.

The test emits `T06_CAPTURE` to preserve its captured evidence:

- Success logger control: `{"level":"info","event":"auth.session_resolve","request_id":"privacy-control","outcome":"ok"}`.
- Social route success/replay/refusal/DB-failure console lines: `[]` (no claim that empty routes emit redacted content).
- Real default error logger control given a nested aliased/self-cyclic social object in an unsupported scalar slot: `{"level":"error","event":"auth.mutation_rejected","request_id":"[REDACTED]","outcome":"error"}`.
- Outbound fetch calls: 0. All three actual routes returned only `503 UNAVAILABLE` under the fixture DB permission failure.

Unit regressions separately check generic first-reference/nested/array/mutual/self-cycle redaction and input immutability; actual logger emitted lines at all levels; repeated structured values in every scalar slot; invalid scalar types and unexecuted toJSON; and injected errors with cyclic confidential causes through all three HTTP adapters. Injected dependency failures are explicitly distinct from the DB permission failure.

The export/AI closed-boundary test walks all nine B6 route roots through an exact local-import inventory, a closed external dependency list and only the exact generated Prisma client exception. It rejects unreviewed dependencies, dynamic import/require, fetch/WebSocket/global network access, file/process/console sinks and eval/Function; eight negative-control attempts prove the detector refuses those additions. The route test independently traps fetch with zero calls. This is a regression guard on the currently delivered B6 source/capability graph with Prisma/adapter as the trusted DB boundary, NOT a general JavaScript sandbox, proof about arbitrary malicious language constructs, auditing of third-party internals, or an exercised exporter/AI integration. No export/AI consumer is delivered here; any future one requires reviewed allowlisted projections and its own outbound-payload tests. No external AI/provider operation was performed.

T06 is complete within that backend boundary. T03/T05 and remaining backend T07 coverage stay on the pre-created serial follow-up cards. Actual rendering/escaping/display journeys belong to F3 and are NOT claimed covered here. Full project gates/build, listening-server access logs, browser/UI journeys, live export/AI consumers, independent QA, remote CI and release acceptance are NOT TESTED by this task.
