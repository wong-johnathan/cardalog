import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";

// Own a fresh loopback server from this checkout's production build. Never
// silently reuse a listening service/another worktree or print server output
// (which can include private DB diagnostics). Non-readiness fails closed.
export async function withBuiltWeb(action, env = process.env, options = {}) {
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
  const child = spawn(options.binary ?? "node_modules/.bin/next",
    options.args ?? ["start", "--hostname", "127.0.0.1", "--port", String(port)],
    { env: childEnv, stdio: "ignore" });
  let ended = false;
  const closed = new Promise((resolve) => {
    child.once("error", () => { ended = true; resolve(); });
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
        const response = await fetch(origin, { signal: AbortSignal.timeout(1000) });
        await response.body?.cancel();
        if (response.status === 200) break;
      } catch { /* bounded readiness, not a test retry */ }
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
    console.log("Owned built web server reaped");
  }
}
