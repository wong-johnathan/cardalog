import {withSuiteGate,waitForQuietWindow} from '../../../scripts/run-suite.mjs';
import {runChild} from '../../../scripts/run-child.mjs';
process.exit(await withSuiteGate(async()=>{
 await waitForQuietWindow();
 return runChild('node_modules/.bin/vitest',['run','--config','vitest.config.ts','tests/unit/b8-retention-plaintext.test.ts','tests/unit/b8-retention-key-access.test.ts','tests/unit/b8-retention-orchestration.test.ts','tests/unit/b8-retention-adapters.test.ts'],process.env);
}));
