import { readdir } from "node:fs/promises";
import { runChild } from "./run-child.mjs";
import { withDisposablePostgres } from "./disposable-postgres.mjs";

const suite = process.argv[2];
if (!["db", "browser", "load"].includes(suite)) {
  console.error("BLOCKED: expected db, browser or load suite"); process.exit(2);
}
const directory = `tests/${suite}`;
let files = [];
try { files = await readdir(directory, { recursive: true }); }
catch (error) { if (error.code !== "ENOENT") throw error; }
const suffix = suite === "browser" ? /\.(?:spec|test)\.tsx?$/ : /\.test\.ts$/;
if (!files.some((file) => suffix.test(file))) {
  console.error(`BLOCKED: ${directory} has no implemented tests. No acceptance claimed.`); process.exit(2);
}

const binary = suite === "browser" ? "playwright" : "vitest";
const args = suite === "browser" ? ["test", "--config", "playwright.config.ts"] : ["run", "--config", "vitest.suites.config.ts"];
args.push(...process.argv.slice(3).filter((argument) => argument !== "--"));
const run = async (url) => {
  return runChild(`node_modules/.bin/${binary}`, args, {
    ...process.env, CARDALOG_TEST_SUITE: suite, ...(url ? { TEST_DATABASE_URL: url } : {}),
  });
};
let code;
try { code = suite === "db" ? await withDisposablePostgres(process.env, run) : await run(); }
catch (error) { console.error("BLOCKED:", error instanceof Error ? error.message : error); code = 2; }
// Upstream async-exit-hook may reset process.exitCode. Exit explicitly only after owned cleanup.
process.exit(code);
