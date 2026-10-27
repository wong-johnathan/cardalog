import { describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";

const script = new URL("../../../scripts/run-suite.mjs", import.meta.url).pathname;
function run(source: string) {
  const child = spawn(process.execPath, ["--input-type=module", "-e", source], { stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { output += chunk; });
  const done = new Promise<{ code: number | null; output: string }>((resolve) => child.once("close", (code) => resolve({ code, output })));
  return { child, done, output: () => output };
}
const waitFor = async (predicate: () => boolean, output: () => string) => {
  for (let n = 0; n < 500; n++) { if (predicate()) return; await new Promise((resolve) => setTimeout(resolve, 10)); }
  throw new Error(`gate readiness not observed: ${output()}`);
};

describe("single-flight suite gate", () => {
  it("waits for foreign heavy work, records recovery, and fails closed at its deadline", async () => {
    const prefix = `import { waitForQuietWindow } from ${JSON.stringify(script)};`;
    const recovered = await run(`${prefix} let scans=0; await waitForQuietWindow({ scan: () => ++scans < 3 ? ['pid=123 vitest'] : [], pollMs: 1, timeoutMs: 1000 }); console.log('QUIET');`).done;
    expect(recovered.code).toBe(0);
    expect(recovered.output).toContain("pid=123 vitest");
    expect(recovered.output).toContain("foreign_work_seen=true");
    expect(recovered.output).toContain("QUIET");
    const blocked = await run(`${prefix} await waitForQuietWindow({ scan: () => ['pid=123 next build'], pollMs: 1, timeoutMs: 5 }); console.log('UNSAFE');`).done;
    expect(blocked.code).not.toBe(0);
    expect(blocked.output).toContain("BLOCKED: no quiet suite window");
    expect(blocked.output).not.toContain("UNSAFE");
  });
  it("detects real foreign heavy processes without classifying its own test ancestors", async () => {
    const prefix = `import { scanHeavyProcesses } from ${JSON.stringify(script)};`;
    const holder = run(`process.title = 'node /synthetic/other-worktree/node_modules/vitest/vitest.mjs'; setInterval(() => {}, 1000); console.log('READY');`);
    try {
      await waitFor(() => holder.output().includes("READY"), holder.output);
      const scan = await run(`${prefix} console.log(JSON.stringify(scanHeavyProcesses()));`).done;
      expect(scan.code).toBe(0);
      expect(scan.output).toContain(`pid=${holder.child.pid} vitest`);
      expect(scan.output).not.toContain("suite-gate.test.ts");
    } finally {
      holder.child.kill("SIGKILL");
      await holder.done;
    }
  });
  it("holds an exclusive kernel lock, fails closed on bounded contention, and releases after failure", async () => {
    const directory = await mkdtemp(join(tmpdir(), "b3-gate-"));
    const lock = join(directory, "gate.lock");
    const prefix = `import { withSuiteGate } from ${JSON.stringify(script)};`;
    const holder = run(`${prefix} await withSuiteGate(async () => { const timer = setInterval(() => {}, 1000); console.log('HOLDING'); await new Promise(r => process.on('SIGTERM',r)); clearInterval(timer); throw new Error('action failed'); }, ${JSON.stringify(lock)}, 1);`);
    try {
      await waitFor(() => holder.output().includes("HOLDING"), holder.output);
      const denied = await run(`${prefix} await withSuiteGate(async () => console.log('UNSAFE'), ${JSON.stringify(lock)}, 0.1);`).done;
      expect(denied.code).not.toBe(0);
      expect(denied.output).toContain("Waiting for exclusive suite gate");
      expect(denied.output).toContain("BLOCKED: suite gate acquisition failed");
      expect(denied.output).not.toContain("UNSAFE");
      holder.child.kill("SIGTERM");
      expect((await holder.done).code).not.toBe(0);
      const next = await run(`${prefix} await withSuiteGate(async () => console.log('ACQUIRED'), ${JSON.stringify(lock)}, 1);`).done;
      expect(next.code).toBe(0);
      expect(next.output).toContain("ACQUIRED");
    } finally {
      holder.child.kill("SIGKILL");
      await holder.done;
      await rm(directory, { recursive: true, force: true });
    }
  });
  it("kernel releases a crashed holder without a stale PID-file lock", async () => {
    const directory = await mkdtemp(join(tmpdir(), "b3-gate-"));
    const lock = join(directory, "gate.lock");
    const prefix = `import { withSuiteGate } from ${JSON.stringify(script)};`;
    const holder = run(`${prefix} await withSuiteGate(async () => { setInterval(() => {}, 1000); console.log('HOLDING'); await new Promise(() => {}); }, ${JSON.stringify(lock)}, 1);`);
    try {
      await waitFor(() => holder.output().includes("HOLDING"), holder.output);
      holder.child.kill("SIGKILL");
      await holder.done;
      expect((await run(`${prefix} await withSuiteGate(async () => {}, ${JSON.stringify(lock)}, 1);`).done).code).toBe(0);
    } finally {
      holder.child.kill("SIGKILL");
      await holder.done;
      await rm(directory, { recursive: true, force: true });
    }
  });
});
