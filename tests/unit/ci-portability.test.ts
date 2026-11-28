import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const suite = new URL("../../scripts/run-suite.mjs", import.meta.url).href;
const web = new URL("../../scripts/built-web.mjs", import.meta.url).href;
const run = (source: string) => spawnSync(process.execPath, ["--input-type=module", "-e", source], { encoding: "utf8", timeout: 15000 });

describe("portable CI without weakening host serialization", () => {
  it("keeps the shared NAS lock, using a runner-local lock only on GitHub Actions", () => {
    const result = run(`import { suiteLockPath } from ${JSON.stringify(suite)};
      console.log(JSON.stringify([
        suiteLockPath({}), suiteLockPath({RUNNER_TEMP:'/tmp/untrusted'}),
        suiteLockPath({GITHUB_ACTIONS:'true',RUNNER_TEMP:'/runner/temp'}),
      ]));
      try { suiteLockPath({GITHUB_ACTIONS:'true',RUNNER_TEMP:'relative'}); process.exit(9); } catch {}`);
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual([
      "/opt/data/cardalog-team/implementation/.cardalog-suite.lock",
      "/opt/data/cardalog-team/implementation/.cardalog-suite.lock",
      "/runner/temp/cardalog-suite.lock",
    ]);
  });

  it("waits for an owned loopback server and reaps it even when the suite fails", async () => {
    const directory = await mkdtemp(join(tmpdir(), "ci-web-"));
    try {
      const fixture = join(directory, "server.mjs");
      await writeFile(fixture, `import {createServer} from 'node:http'; createServer((_q,r)=>r.end('ready')).listen(Number(process.env.PORT),'127.0.0.1');`);
      const result = run(`import {withBuiltWeb} from ${JSON.stringify(web)};
        let origin;
        try { await withBuiltWeb(async (env)=>{ origin=env.TEST_BASE_URL; if((await fetch(origin)).status!==200) throw Error('not ready'); throw Error('SUITE_FAILURE'); }, {}, {binary:process.execPath,args:[${JSON.stringify(fixture)}],timeoutMs:3000}); }
        catch(e) { if(e.message!=='SUITE_FAILURE') throw e; }
        try { await fetch(origin); throw Error('SERVER_LEAK'); } catch(e) { if(e.message==='SERVER_LEAK') throw e; }
        console.log('REAPED');`);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain("REAPED");
      const failed = run(`import {withBuiltWeb} from ${JSON.stringify(web)};
        await withBuiltWeb(()=>{throw Error('UNSAFE');}, {}, {binary:process.execPath,args:['--version'],timeoutMs:500});`);
      expect(failed.status).not.toBe(0);
      expect(failed.stderr).toContain("BUILT_WEB_EXITED");
      expect(failed.stderr).not.toContain("Error: UNSAFE");
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
});
