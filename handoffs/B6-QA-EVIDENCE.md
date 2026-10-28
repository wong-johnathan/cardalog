# B6 QA repair evidence ledger

Source: `/opt/data/cardalog-team/workspace/qa-r4/B6/TEST_REPORT.md` at failed SHA `2724948040402a33905e483a81bec9012db602b9`.

This ledger is incremental. A listed test is evidence only after its recorded command passes at the repair SHA.

| Request | Current repair evidence | Status / remaining work |
|---|---|---|
| T01 route identity/oracle/report scope | `tests/db/social/report-route.test.ts`: exact exported `POST /api/reports` and `GET /api/reports` routes with real restricted-role sessions; anonymous/cross-site refusal; stranger and operator existing-vs-nonexistent private-message response equivalence; zero refused-request reports, receipts, message or conversation effects; buyer/seller participant success and replay; unchanged LISTING/USER scope; operator queue readback. | Implemented at `eef8f817b9589dedcfe7bd989a4fd337bf1c2ef2`. Existing inaccessible and nonexistent MESSAGE IDs both return the same `404 NOT_FOUND` response contract. |
| T02 ACK ordering/system identity/cross-user/cross-thread/two-connection races | — | Remaining child task. |
| T03 enquiry new-key/parallel dedupe and send replay/lost ACK | — | Remaining child task; migration 024 contract changes may be extended only under the lead authorization. |
| T04 report→disable→bounded B4 cleanup→confirm race and completed evidence | `tests/db/social/disable-cleanup.test.ts`: future-due seller/buyer handover, restricted-role denial, partial rollback/resume, completed-row preservation, stable duplicate sweep, and forced two-connection disable/confirm winner orders. | Implemented on task `t_36138e53`; exact commit SHA is recorded in the task handoff. |
| T05 moderation same-key recovery/fault atomicity/target bounds | — | Remaining child task. |
| T06 real logs, alias/cycle/social redaction, export/AI closed boundary | — | Remaining child task. |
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
