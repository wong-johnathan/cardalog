import { withSuiteGate, waitForQuietWindow } from '../../../scripts/run-suite.mjs';
import { withDisposablePostgres } from '../../../scripts/disposable-postgres.mjs';
import { runChild } from '../../../scripts/run-child.mjs';
// Run from the repository root. Uses existing pinned tooling and disposable
// PostgreSQL only; emits diagnostics, NOT deletion/security acceptance.
const code = await withSuiteGate(async () => {
  await waitForQuietWindow();
  return withDisposablePostgres(process.env, (url) =>
    runChild('node_modules/.bin/tsx', ['docs/b8/evidence/deletion-contract-probe.ts'], { ...process.env, TEST_DATABASE_URL: url }));
});
process.exit(code);
