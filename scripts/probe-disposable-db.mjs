import { withSuiteGate, waitForQuietWindow } from "./run-suite.mjs";
import { withDisposablePostgres } from "./disposable-postgres.mjs";
import { runChild } from "./run-child.mjs";

let code = 2;
try {
  code = await withSuiteGate(async () => {
    await waitForQuietWindow();
    return withDisposablePostgres(process.env, (url) => runChild("node_modules/.bin/tsx", ["scripts/probe-db.ts"], {
      ...process.env, TEST_DATABASE_URL: url,
    }));
  });
} catch { console.error("BLOCKED: disposable PostgreSQL probe setup failed (details withheld)"); }
// embedded-postgres's async-exit-hook must not replace a failed probe's status.
process.exit(code);
