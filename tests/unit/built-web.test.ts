import { expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const web = new URL("../../scripts/built-web.mjs", import.meta.url).href;
async function scenario(body: string, expected: string, missing = false) {
  const directory = await mkdtemp(join(tmpdir(), "built-web-"));
  try {
    const fixture = join(directory, "child.mjs");
    await writeFile(fixture, body);
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
      import {withBuiltWeb} from ${JSON.stringify(web)};
      let action=false;
      try { await withBuiltWeb(async()=>{action=true;}, {}, {binary:${JSON.stringify(missing ? join(directory, "absent") : process.execPath)},args:[${JSON.stringify(fixture)}],timeoutMs:600,onDiagnostic:d=>console.log('CALLBACK',JSON.stringify(d))}); }
      catch(e) { console.log('FAILURE',e.message); }
      console.log('ACTION',action);
    `], { encoding: "utf8", timeout: 10000 });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(expected);
    expect(result.stdout).toContain("ACTION false");
    expect(result.stdout).toContain("Owned built web server reaped");
    expect(result.stdout).toContain('"port":');
    expect(result.stdout).toContain('"resources":');
    expect(result.stdout).toContain('CALLBACK');
    expect(result.stdout + result.stderr).not.toContain("TOPSECRET");
    return result.stdout;
  } finally { await rm(directory, { recursive: true, force: true }); }
}

it("classifies persistent HTTP 500 without leaking child diagnostics or response bodies", async () => {
  const output = await scenario(`import {createServer} from 'node:http'; console.error('postgres://user:TOPSECRET@host/db token=TOPSECRET'); createServer((_q,r)=>{r.statusCode=500;r.end('TOPSECRET');}).listen(Number(process.env.PORT),'127.0.0.1');`, "BUILT_WEB_READINESS_TIMEOUT");
  expect(output).toContain('"last_status":500');
  expect(output).toContain('"child_output_seen":true');
});
it("records early process exit and a fixed missing-build category, not raw child output", async () => {
  const output = await scenario(`console.error('Could not find a production build TOPSECRET');process.exit(7);`, "BUILT_WEB_EXITED_BEFORE_READY");
  expect(output).toContain('"exit_code":7');
  expect(output).toContain('"child_categories":["missing-build"]');
});
it("records spawn error and cleans up even when no process starts", async () => {
  const output = await scenario("", "BUILT_WEB_EXITED_BEFORE_READY", true);
  expect(output).toContain('"spawn_error":"ENOENT"');
});
it("classifies transport refusal while a live child never listens", async () => {
  const output = await scenario(`console.error('TOPSECRET');setInterval(()=>{},1000);`, "BUILT_WEB_READINESS_TIMEOUT");
  expect(output).toContain('"transport":"refused"');
});
it("fails closed before spawn when this checkout has no production build", async () => {
  const directory = await mkdtemp(join(tmpdir(), "missing-build-"));
  try {
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
      import {withBuiltWeb} from ${JSON.stringify(web)};
      try { await withBuiltWeb(()=>{throw Error('UNSAFE');}); }
      catch(e) { console.log(e.message); }
    `], { cwd: directory, encoding: "utf8", timeout: 10000 });
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe("BUILT_WEB_MISSING_BUILD");
    expect(result.stderr).toBe("");
  } finally { await rm(directory, { recursive: true, force: true }); }
});
