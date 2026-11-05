import { withSuiteGate, waitForQuietWindow } from '../../../scripts/run-suite.mjs';
import { withDisposablePostgres } from '../../../scripts/disposable-postgres.mjs';
import { runChild } from '../../../scripts/run-child.mjs';
// Deliberately preserves red output until migration025 changes the view.
const code = await withSuiteGate(async () => {
  await waitForQuietWindow();
  return withDisposablePostgres(process.env, (url) =>
    runChild('node_modules/.bin/vitest', ['run', '--config', 'vitest.suites.config.ts',
      'tests/db/lifecycle/deletion-cutoff-contract.test.ts',
      'tests/db/lifecycle/retention-characterization.test.ts'],
    { ...process.env, TEST_DATABASE_URL: url, CARDALOG_TEST_SUITE: 'db' }));
});
process.exit(code);
