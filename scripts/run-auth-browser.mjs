// Run the REAL (non-intercepted) auth CSRF browser proof against `next start` +
// real Chromium + a real disposable PostgreSQL. This is the evidence test; the
// intercepted F0 specs are fast feedback only.
import { withSuiteGate, waitForQuietWindow } from "./run-suite.mjs";
import { withDisposablePostgres } from "./disposable-postgres.mjs";
import { runChild } from "./run-child.mjs";

const code = await withSuiteGate(async () => {
  await waitForQuietWindow();
  return withDisposablePostgres(
    { ...process.env, CARDALOG_DISPOSABLE_DB: "1" },
    (url) => runChild("node_modules/.bin/vitest", ["run", "--config", "vitest.auth-browser.config.ts"], {
      ...process.env,
      TEST_DATABASE_URL: url,
      CHROMIUM_EXECUTABLE_PATH: process.env.CHROMIUM_EXECUTABLE_PATH ?? "/opt/data/.cache/ms-playwright/chromium-1243/chrome-linux64/chrome",
    }),
  );
});
console.log("AUTH_BROWSER_EXIT", code);
process.exit(code);
