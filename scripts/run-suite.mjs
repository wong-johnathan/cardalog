import { readdir } from "node:fs/promises";
import { spawnSync } from "node:child_process";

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
if (suite === "db" && (!process.env.TEST_DATABASE_URL || process.env.CARDALOG_DISPOSABLE_DB !== "1")) {
  console.error("BLOCKED: explicit TEST_DATABASE_URL and CARDALOG_DISPOSABLE_DB=1 required"); process.exit(2);
}
const binary = suite === "browser" ? "playwright" : "vitest";
const args = suite === "browser" ? ["test", "--config", "playwright.config.ts"] : ["run", "--config", "vitest.suites.config.ts"];
args.push(...process.argv.slice(3).filter((argument) => argument !== "--"));
const result = spawnSync(`node_modules/.bin/${binary}`, args, { stdio: "inherit", env: { ...process.env, CARDALOG_TEST_SUITE: suite } });
if (result.error) console.error(`BLOCKED: ${binary} could not execute (${result.error.code})`);
process.exitCode = result.status ?? 2;
