import { open, readdir } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { isAbsolute, join } from "node:path";
import { runChild } from "./run-child.mjs";
import { withDisposablePostgres } from "./disposable-postgres.mjs";
import { withBuiltWeb } from "./built-web.mjs";

// Inspect executable commands, not arbitrary argument substrings (which may
// contain source text). Exclude this process and its ancestors, including the
// test runner invoking this module. Do not print argv: it can contain secrets.
export function scanHeavyProcesses() {
  const result = spawnSync("ps", ["-eo", "pid=,ppid=,args="], { encoding: "utf8" });
  if (result.error || result.status !== 0) throw new Error("BLOCKED: cannot inspect quiet window");
  const rows = result.stdout.split("\n").flatMap((line) => {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+(.+)$/);
    return match ? [{ pid: Number(match[1]), parent: Number(match[2]), command: match[3] }] : [];
  });
  const excluded = new Set();
  let pid = process.pid;
  while (pid && !excluded.has(pid)) {
    excluded.add(pid);
    pid = rows.find((row) => row.pid === pid)?.parent;
  }
  return rows.flatMap((row) => {
    if (excluded.has(row.pid)) return [];
    const executable = row.command.split(/\s+/)[0].split("/").pop();
    if (!/^(?:node|nodejs|vitest.*|playwright.*|next.*)$/.test(executable)) return [];
    const label = /(?:^|[/\s])vitest(?:[/\s.]|$)/.test(row.command) ? "vitest"
      : /(?:^|[/\s])playwright(?:[/\s.]|$)/.test(row.command) ? "playwright"
      : /(?:^|[/\s])next(?:-server|[/\s].*(?:build|dev|start))/.test(row.command) ? "next build/server" : null;
    return label ? [`pid=${row.pid} ${label}`] : [];
  });
}

export async function waitForQuietWindow({ scan = scanHeavyProcesses, timeoutMs = 30 * 60 * 1000, pollMs = 2000 } = {}) {
  const started = performance.now();
  let seen = false;
  for (;;) {
    const foreign = scan();
    const elapsed = Math.round(performance.now() - started);
    if (!foreign.length) {
      console.log(`Quiet suite window verified waited_ms=${elapsed} foreign_work_seen=${seen}`);
      return;
    }
    seen = true;
    console.log(`Waiting for quiet suite window elapsed_ms=${elapsed}: ${foreign.join(", ")}`);
    if (elapsed >= timeoutMs) throw new Error("BLOCKED: no quiet suite window within bounded wait");
    await new Promise((resolve) => setTimeout(resolve, Math.min(pollMs, timeoutMs - elapsed)));
  }
}

// All worktrees on this host share one lock. Never unlink: waiting open file
// descriptions must continue to refer to the same inode. Kernel flock ownership
// follows this descriptor and is released even on SIGKILL, not a stale PID file.
export function suiteLockPath(env = process.env) {
  // GitHub jobs have isolated hosts. Never change the shared NAS lock merely
  // because RUNNER_TEMP/CI is set by an unrelated local tool.
  if (env.GITHUB_ACTIONS !== "true") return "/opt/data/cardalog-team/implementation/.cardalog-suite.lock";
  if (!env.RUNNER_TEMP || !isAbsolute(env.RUNNER_TEMP)) throw new Error("BLOCKED: absolute RUNNER_TEMP required on Actions");
  return join(env.RUNNER_TEMP, "cardalog-suite.lock");
}
export async function withSuiteGate(action, lockPath = suiteLockPath(), waitSeconds = 120) {
  const started = performance.now();
  const handle = await open(lockPath, "a", 0o600);
  try {
    console.log(`Waiting for exclusive suite gate (bounded ${waitSeconds}s)`);
    const result = spawnSync("flock", ["--exclusive", "--wait", String(waitSeconds), "3"], {
      stdio: ["ignore", "inherit", "inherit", handle.fd],
    });
    if (result.error || result.status !== 0) throw new Error("BLOCKED: suite gate acquisition failed");
    console.log(`Exclusive suite gate acquired at=${new Date().toISOString()} waited_ms=${Math.round(performance.now() - started)}`);
    return await action();
  } finally {
    await handle.close();
    console.log(`Suite gate released total_duration_ms=${Math.round(performance.now() - started)}`);
  }
}

async function main() {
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
const run = async (url, webEnv = process.env) => {
  return runChild(`node_modules/.bin/${binary}`, args, {
    ...webEnv, CARDALOG_TEST_SUITE: suite, ...(url ? { TEST_DATABASE_URL: url } : {}),
  });
};
let code;
try { code = await withSuiteGate(async () => {
  await waitForQuietWindow();
  const started = performance.now();
  try { return await (suite === "db" ? withDisposablePostgres(process.env, run)
    : suite === "browser" ? withBuiltWeb((env) => run(undefined, env)) : run()); }
  finally { console.log(`Final suite duration_ms=${Math.round(performance.now() - started)}`); }
}); }
catch (error) { console.error("BLOCKED:", error instanceof Error ? error.message : error); code = 2; }
// Upstream async-exit-hook may reset process.exitCode. Exit explicitly only after owned cleanup.
process.exit(code);
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
