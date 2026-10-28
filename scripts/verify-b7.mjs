import { withSuiteGate, waitForQuietWindow } from "./run-suite.mjs";
import { runChild } from "./run-child.mjs";
const [command, ...args] = process.argv.slice(2);
if (!command) throw new Error("command required");
const code = await withSuiteGate(async () => {
  await waitForQuietWindow();
  return runChild(command, args, process.env);
});
process.exit(code);
