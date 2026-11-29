import { withSuiteGate, waitForQuietWindow } from '../run-suite.mjs';
import { withDisposablePostgres } from '../disposable-postgres.mjs';
import { runChild } from '../run-child.mjs';
const code=await withSuiteGate(async()=>{
  await waitForQuietWindow();
  const target=process.argv[2] ?? 'ops/poc/probe.ts';
  if(!['ops/poc/probe.ts','ops/poc/diagnose-public.ts'].includes(target)) throw new Error('UNSUPPORTED_PROBE');
  return withDisposablePostgres({...process.env,CARDALOG_DISPOSABLE_DB:'1'},url=>runChild(process.execPath,['--conditions=react-server','--import','tsx',target],{...process.env,TEST_DATABASE_URL:url,CARDALOG_DISPOSABLE_DB:'1'}));
});
// embedded-postgres installs an async exit hook; exit only after owned cleanup.
process.exit(code);
