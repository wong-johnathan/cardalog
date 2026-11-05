import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { withSuiteGate, waitForQuietWindow } from "./run-suite.mjs";
import { withDisposablePostgres } from "./disposable-postgres.mjs";
import { runChild } from "./run-child.mjs";

// Always build this checkout; never accept a stale .next or another worktree.
process.chdir(fileURLToPath(new URL("..", import.meta.url)));
let code = 2;
try {
  code = await withSuiteGate(async () => {
    await waitForQuietWindow();
    const env = { ...process.env, NEXT_TELEMETRY_DISABLED: "1" };
    for (const [binary, args] of [
      ["prisma", ["generate"]], ["next", ["build", "--webpack"]],
    ]) {
      const result = await runChild(resolve(`node_modules/.bin/${binary}`), args, env);
      if (result !== 0) return result;
    }
    return withDisposablePostgres(env, (url) => runChild(resolve("node_modules/.bin/vitest"),
      ["run", "--config", "vitest.production.config.ts"], { ...env, TEST_DATABASE_URL: url }));
  });
} catch (error) {
  console.error("BLOCKED:", error instanceof Error ? error.message : error);
}
process.exit(code);
