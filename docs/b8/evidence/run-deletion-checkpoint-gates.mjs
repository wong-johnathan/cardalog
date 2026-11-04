import { withSuiteGate, waitForQuietWindow } from '../../../scripts/run-suite.mjs';
import { runChild } from '../../../scripts/run-child.mjs';
const code = await withSuiteGate(async () => {
  await waitForQuietWindow();
  const steps = [
    ['node', ['docs/b8/verify-prerequisites.mjs']],
    ['node_modules/.bin/prisma', ['generate']],
    ['node_modules/.bin/eslint', ['.', '--max-warnings', '0']],
    ['node_modules/.bin/tsc', ['--noEmit']],
    ['node_modules/.bin/tsc', ['-p', 'tsconfig.worker.json']],
    ['node_modules/.bin/vitest', ['run', '--config', 'vitest.config.ts']],
    ['node_modules/.bin/next', ['build', '--webpack']],
    ['node', ['--test', 'tests/lifecycle/key-deadline-checkpoint.mjs']],
    ['git', ['diff', '--check']],
  ];
  for (const [command, args] of steps) {
    console.log(`STEP ${command} ${args.join(' ')}`);
    const exit = await runChild(command, args, process.env);
    console.log(`RESULT exit=${exit}`);
    if (exit !== 0) return exit;
  }
  return 0;
});
process.exit(code);
