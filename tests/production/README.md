# Built listings authorization regression

Run from this checkout (or invoke the script by its checkout-relative path):

    CARDALOG_DISPOSABLE_DB=1 CHROMIUM_EXECUTABLE_PATH=/path/to/existing/chrome node scripts/test-listings-production.mjs

`pnpm test:listings:production` invokes the same script. Chromium must already be installed; omit `CHROMIUM_EXECUTABLE_PATH` only when Playwright's pinned local browser is installed. There is no browser download, request interception, external provider or skip fallback.

The entry point changes cwd to its own repository root, takes the established host-wide exclusive suite lock, verifies a quiet window, generates Prisma, builds that checkout with `next build --webpack`, then provisions real disposable PostgreSQL. It never accepts an existing build instead of building. Build/generation failures propagate their nonzero status. Missing DB opt-in/driver/server or Chromium fails the command; no tests is also a failure. An explicitly supplied TEST_DATABASE_URL must satisfy the existing disposable database safety checks.

The production entry point exercised is `next start` (the same Next production server used by the package's `web` command), bound only to loopback. The test does not claim Docker/standalone-image acceptance. It asserts a genuine restricted LOGIN's `session_user` and `current_user`, restricted role flags, and denied User INSERT. Do not replace LOGIN credentials with admin credentials plus SET ROLE: guarded admission deliberately checks session_user.

The real opaque cookie is server-hashed in the seeded Session row. Chromium navigates to the built application and issues a same-origin JSON POST. Direct service denial and authenticated GET are checked separately. The POST must return exactly 403 `{ ok: false, error: { code: "VERIFICATION_REQUIRED" } }`. Anonymous POST must return 401; missing/foreign Origin and cross-site metadata must return generic 403. Every application table's row count is compared before/after, including Listing, MutationReceipt, StockVersion and Outbox. Browser, app process, DB connections, roles and disposable cluster are owned and closed by the test/runner.

Regression diagnosis: Next 16.4's production route-module can construct an internal request URL without the listening port. Comparing browser Origin to that synthetic URL rejects a legitimate same-origin request before session resolution. The listings adapter instead compares Origin against the incoming HTTP Host authority (including port) and request URL protocol. It does not use forwarded-host overrides, compare hostnames alone, or bypass the cross-site check. Focused unit tests cover the lost-port case and malformed/mismatched authority.
