import { mkdir, writeFile } from "node:fs/promises";
import { withSuiteGate, waitForQuietWindow } from "./run-suite.mjs";
import { withDisposablePostgres } from "./disposable-postgres.mjs";
import { runChild } from "./run-child.mjs";
const stage = process.argv.includes("--red") ? "red" : process.argv.includes("--focused") ? "focused" : "full";
const env = { ...process.env, CARDALOG_DISPOSABLE_DB: "1" };
await mkdir(".verification", { recursive: true });
const results = [];
async function run(label, command, args, environment = env) {
  const start = performance.now();
  console.log("OWNER_OVERLAY_GATE", label, command, JSON.stringify(args));
  const exit = await runChild(command, args, environment);
  results.push({ label, command, args, exit, duration_ms: Math.round(performance.now() - start) });
  await writeFile(`.verification/owner-overlay-${stage}.json`, JSON.stringify(results, null, 2));
  if (exit) throw new Error(`${label} failed exit=${exit}`);
}
let code = 0;
try {
  await withSuiteGate(async () => {
    await waitForQuietWindow({ timeoutMs: 600000, pollMs: 10000 });
    await run("prisma", "node_modules/.bin/prisma", ["generate"]);
    if (stage === "full") {
      await run("types", "node_modules/.bin/tsc", ["--noEmit"]);
      await run("worker-types", "node_modules/.bin/tsc", ["-p", "tsconfig.worker.json"]);
      await run("lint", "node_modules/.bin/eslint", [".", "--max-warnings", "0"]);
      await run("unit", "node_modules/.bin/vitest", ["run", "--config", "vitest.config.ts"]);
    }
    await withDisposablePostgres(env, async url => {
      const args = ["run", "--config", "vitest.suites.config.ts"];
      if (stage !== "full") args.push("tests/db/ingestion/owner-completion.test.ts");
      await run(stage === "full" ? "full-db" : "owner-db-http", "node_modules/.bin/vitest", args, { ...env, TEST_DATABASE_URL: url, CARDALOG_TEST_SUITE: "db" });
    });
    if (stage === "full") await run("build", "node_modules/.bin/next", ["build", "--webpack"]);
  }, undefined, 600);
} catch (error) { console.error(error.message); code = 1; }
process.exit(code);
