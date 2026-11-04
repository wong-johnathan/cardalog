import { withSuiteGate, waitForQuietWindow } from '../../../scripts/run-suite.mjs';
import { withDisposablePostgres } from '../../../scripts/disposable-postgres.mjs';
import { runChild } from '../../../scripts/run-child.mjs';
const files=process.argv.slice(2);
if(!files.length || files.some(f=>!/^tests\/db\/[\w/.-]+\.test\.ts$/.test(f))) throw new Error('EXPLICIT_DB_TEST_FILES_REQUIRED');
const code = await withSuiteGate(async () => {
  await waitForQuietWindow();
  return withDisposablePostgres(process.env,url=>runChild('node_modules/.bin/vitest',['run','--config','vitest.suites.config.ts',...files],{...process.env,TEST_DATABASE_URL:url,CARDALOG_TEST_SUITE:'db'}));
});
process.exit(code);
