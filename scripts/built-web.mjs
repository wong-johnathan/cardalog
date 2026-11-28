import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";

// Never retain raw child output, argv, env, HTTP bodies or exception messages.
// Only fixed categories are emitted; even unknown secrets cannot cross this
// allowlist. Chunk boundaries are handled in bounded, memory-only storage.
async function resourceLimits() {
  const limits = {};
  for (const [name, path] of Object.entries({ memory_max: "/sys/fs/cgroup/memory.max", cpu_max: "/sys/fs/cgroup/cpu.max", memory_v1: "/sys/fs/cgroup/memory/memory.limit_in_bytes", cpu_quota_v1: "/sys/fs/cgroup/cpu,cpuacct/cpu.cfs_quota_us", cpu_period_v1: "/sys/fs/cgroup/cpu,cpuacct/cpu.cfs_period_us" })) {
    try { const value = (await readFile(path, "utf8")).trim(); if (/^(?:max|\d+|-1)(?: \d+)?$/.test(value)) limits[name] = value; }
    catch { /* unavailable is not unlimited */ }
  }
  try { const cpus = (await readFile("/sys/fs/cgroup/cpuset/cpuset.cpus", "utf8")).trim(); if (/^\d+(?:[-,]\d+)*$/.test(cpus)) limits.cpuset = cpus; }
  catch { /* unavailable */ }
  return limits;
}

// Own a fresh loopback server from this checkout's production build. Never
// silently reuse a listening service/another worktree or print server output
// (which can include private DB diagnostics). Non-readiness fails closed.
export async function withBuiltWeb(action, env = process.env, options = {}) {
  let build = null;
  try { build = createHash("sha256").update(await readFile(".next/BUILD_ID")).digest("hex"); }
  catch { /* custom test children need no Next build */ }
  if (!options.binary && !build) throw new Error("BUILT_WEB_MISSING_BUILD");
  const port = await new Promise((resolve, reject) => {
    const listener = createServer();
    listener.once("error", reject);
    listener.listen(0, "127.0.0.1", () => {
      const selected = listener.address().port;
      listener.close((error) => error ? reject(error) : resolve(selected));
    });
  });
  const origin = `http://127.0.0.1:${port}`;
  const childEnv = { ...env, PORT: String(port), TEST_BASE_URL: origin, NEXT_TELEMETRY_DISABLED: "1",
    ...(options.sameOriginMutations ? { CARDALOG_TRUSTED_ORIGIN: origin } : {}) };
  const resources = await resourceLimits();
  const child = spawn(options.binary ?? "node_modules/.bin/next",
    options.args ?? ["start", "--hostname", "127.0.0.1", "--port", String(port)],
    { env: childEnv, stdio: ["ignore", "pipe", "pipe"] });
  const diagnostic = { port, build_sha256: build, resources, pid: child.pid ?? null,
    spawned: false, spawn_error: null, exit_code: null, signal: null,
    last_status: null, transport: null, probes: 0, child_output_seen: false, child_categories: [] };
  const categories = new Set();
  for (const stream of [child.stdout, child.stderr]) {
    let bounded = "";
    stream.on("data", chunk => {
      diagnostic.child_output_seen = true;
      bounded = (bounded + chunk.toString()).slice(-4096);
      for (const [name, pattern] of [["missing-build", /Could not find a production build/i], ["address-in-use", /EADDRINUSE/], ["permission", /EACCES|EPERM/], ["heap-limit", /heap out of memory|Reached heap limit/i], ["next-ready", /Ready in/]]) {
        if (pattern.test(bounded)) categories.add(name);
      }
      diagnostic.child_categories = [...categories].sort();
    });
  }
  let ended = false;
  const closed = new Promise((resolve) => {
    child.once("spawn", () => { diagnostic.spawned = true; });
    child.once("error", error => { diagnostic.spawn_error = ["ENOENT", "EACCES", "EPERM"].includes(error.code) ? error.code : "OTHER"; ended = true; });
    child.once("exit", (code, signal) => { ended = true; diagnostic.exit_code = code; diagnostic.signal = signal; });
    child.once("close", () => { ended = true; resolve(); });
  });
  const interrupt = () => child.kill("SIGTERM");
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  try {
    const deadline = performance.now() + (options.timeoutMs ?? 60000);
    for (;;) {
      if (ended) throw new Error("BUILT_WEB_EXITED_BEFORE_READY");
      try {
        diagnostic.probes++;
        const response = await fetch(origin, { signal: AbortSignal.timeout(1000) });
        diagnostic.last_status = response.status;
        diagnostic.transport = null;
        await response.body?.cancel();
        if (response.status === 200) break;
      } catch (error) {
        diagnostic.transport = error.cause?.code === "ECONNREFUSED" ? "refused" : error.name === "TimeoutError" ? "timeout" : "other";
      }
      if (performance.now() >= deadline) throw new Error("BUILT_WEB_READINESS_TIMEOUT");
      await delay(100);
    }
    console.log("Owned built Next loopback server ready (not domain acceptance)");
    const result = await action(childEnv);
    if (ended) throw new Error("BUILT_WEB_EXITED_DURING_SUITE");
    return result;
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
    if (!ended) child.kill("SIGTERM");
    const kill = setTimeout(() => { if (!ended) child.kill("SIGKILL"); }, 5000);
    try { await closed; } finally { clearTimeout(kill); }
    console.log("BUILT_WEB_DIAGNOSTIC", JSON.stringify(diagnostic));
    console.log("Owned built web server reaped");
    await options.onDiagnostic?.(diagnostic);
  }
}
