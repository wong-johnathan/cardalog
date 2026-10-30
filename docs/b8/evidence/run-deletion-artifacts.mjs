import { withSuiteGate, waitForQuietWindow } from '../../../scripts/run-suite.mjs';
import { withDisposablePostgres } from '../../../scripts/disposable-postgres.mjs';
import { runChild } from '../../../scripts/run-child.mjs';
const code = await withSuiteGate(async () => {
  await waitForQuietWindow();
  return withDisposablePostgres(process.env, url => runChild('node_modules/.bin/tsx', ['docs/b8/evidence/generate-deletion-artifacts.ts'], {...process.env, TEST_DATABASE_URL:url}));
});
process.exit(code);
