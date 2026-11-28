import { expect, it } from "vitest";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

it("full verification never drops later gates after a failure and records per-gate timing", async () => {
  const directory = await mkdtemp(join(tmpdir(), "verify-orchestration-"));
  try {
    const fake = join(directory, "synthetic-runner.cjs");
    // Explicit orchestration fixture: it does not execute or claim domain gates.
    await writeFile(fake, "process.exit(process.argv[3]==='lint'||process.argv[3]==='test:load'?2:0);");
    const script = new URL("../../scripts/verify.mjs", import.meta.url).pathname;
    const run = spawnSync(process.execPath, [script], { cwd: directory, env: { ...process.env, npm_execpath: fake }, encoding: "utf8", timeout: 10000 });
    expect(run.status, run.stderr).toBe(1);
    const [runDirectory] = await readdir(join(directory, ".verification"));
    const result = JSON.parse(await readFile(join(directory, ".verification", runDirectory!, "results.json"), "utf8"));
    expect(result.scope).toBe("full");
    expect(result.results.map((r: {gate: string}) => r.gate)).toEqual(["lint", "typecheck", "typecheck:worker", "test:coverage", "build", "probe:db", "test:db", "test:browser", "test:load"]);
    for (const r of result.results) {
      expect(r.exit_code).toBe(["lint", "test:load"].includes(r.gate) ? 2 : 0);
      expect(Number.isFinite(Date.parse(r.started_utc))).toBe(true);
      expect(r.duration_ms).toBeGreaterThanOrEqual(0);
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});
