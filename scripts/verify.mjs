import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

if (process.argv.slice(2).some((arg) => arg !== "--local")) {
  console.error("Usage: pnpm verify [--local]"); process.exit(2);
}
const local = process.argv.includes("--local");
const gates = local ? ["lint", "typecheck", "typecheck:worker", "test", "build"] : ["lint", "typecheck", "typecheck:worker", "test:coverage", "build", "probe:db", "test:db", "test:browser", "test:load"];
const destination = resolve(".verification", new Date().toISOString().replaceAll(":", "-"));
await mkdir(destination, { recursive: true });
const results = [];
for (const gate of gates) {
  const startedUtc = new Date().toISOString();
  const started = performance.now();
  const args = process.env.npm_execpath ? [process.env.npm_execpath, "run", gate] : ["run", gate];
  const command = process.env.npm_execpath ? process.execPath : "pnpm";
  let output = "";
  const status = await new Promise((done) => {
    const child = spawn(command, args, { env: { ...process.env, NEXT_TELEMETRY_DISABLED: "1" }, stdio: ["ignore", "pipe", "pipe"] });
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => { output += chunk; process.stdout.write(chunk); });
    child.on("error", (error) => { output += `Runner error: ${error.code}\n`; });
    child.on("close", (code) => done(code ?? 1));
  });
  await writeFile(resolve(destination, `${gate.replaceAll(":", "-")}.log`), output);
  results.push({ gate, exit_code: status, started_utc: startedUtc, duration_ms: Math.round(performance.now() - started) });
}
await writeFile(resolve(destination, "results.json"), JSON.stringify({ scope: local ? "local-subset-not-full-acceptance" : "full", results }, null, 2));
console.log(`Verification evidence: ${destination}`);
if (local) console.log("Local subset only: DB/browser/load/image/remote CI and product acceptance NOT established.");
process.exitCode = results.some((result) => result.exit_code !== 0) ? 1 : 0;
