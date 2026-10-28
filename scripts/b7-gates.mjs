import { mkdir, writeFile } from "node:fs/promises";
import { withSuiteGate, waitForQuietWindow } from "./run-suite.mjs";
import { runChild } from "./run-child.mjs";
import { withDisposablePostgres } from "./disposable-postgres.mjs";
await mkdir(".verification", { recursive: true });
const results = [];
const env = { ...process.env, CARDALOG_DISPOSABLE_DB: "1" };
async function run(label, command, args, environment = env) {
  const started = performance.now(); console.log("B7_GATE", label, command, JSON.stringify(args));
  const exit = await runChild(command, args, environment);
  results.push({ label, command, args, exit, duration_ms: Math.round(performance.now() - started) });
  await writeFile(".verification/B7-gates.json", JSON.stringify(results, null, 2));
  if (exit) throw new Error(`${label} failed exit=${exit}`);
}
let exit = 0;
try {
  await withSuiteGate(async () => {
    await waitForQuietWindow({ timeoutMs: 600000, pollMs: 10000 });
    await run("022-function-catalogue", "node", ["scripts/regen-contract-022.mjs"]);
    await run("types", "node_modules/.bin/tsc", ["--noEmit"]);
    await run("worker-compile", "node_modules/.bin/tsc", ["-p", "tsconfig.worker.json"]);
    await run("lint", "node_modules/.bin/eslint", [".", "--max-warnings", "0"]);
    await run("unit", "node_modules/.bin/vitest", ["run", "--config", "vitest.config.ts"]);
    await withDisposablePostgres(env, url => run("targeted-ingestion", "node_modules/.bin/vitest", ["run", "--config", "vitest.suites.config.ts", "ingestion"], { ...env, TEST_DATABASE_URL: url, CARDALOG_TEST_SUITE: "db" }));
    if (!process.argv.includes("--targeted")) {
      await withDisposablePostgres(env, url => run("full-db", "node_modules/.bin/vitest", ["run", "--config", "vitest.suites.config.ts"], { ...env, TEST_DATABASE_URL: url, CARDALOG_TEST_SUITE: "db" }));
      await run("next-build", "node_modules/.bin/next", ["build", "--webpack"]);
    }
  }, undefined, 600);
} catch (error) {
  console.error(error instanceof Error ? error.message : "B7 gate failed"); exit = 1;
  results.push({ label: "runner", exit, error: error instanceof Error ? error.message : "gate failed" });
  await writeFile(".verification/B7-gates.json", JSON.stringify(results, null, 2));
}
process.exit(exit);
