import { createServer } from "node:net";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { runChild } from "../../scripts/run-child.mjs";

describe("asynchronous suite child lifecycle", () => {
  it("keeps the owning event loop serving while the child waits for it", async () => {
    const server = createServer((socket) => { socket.end("parent-served"); });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("missing port");
      const code = await runChild(process.execPath, ["--input-type=module", "-e", `
        import { connect } from 'node:net';
        const socket=connect(${address.port}, '127.0.0.1');
        let response=''; socket.on('data', data=>response+=data);
        socket.on('end', ()=>process.exit(response==='parent-served'?0:1));
        socket.setTimeout(2000, ()=>process.exit(9));
      `], { ...process.env });
      expect(code).toBe(0);
    } finally { await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
  });
  it("preserves explicit child exits and argument/environment forwarding", async () => {
    expect(await runChild(process.execPath, ["-e", "process.exit(process.env.SUITE_PROBE==='set' && process.argv[1]==='filter'?7:1)", "filter"], { ...process.env, SUITE_PROBE: "set" })).toBe(7);
  });
  it("fails closed on spawn errors", async () => {
    expect(await runChild("/cardalog/missing-executable", [], process.env)).toBe(2);
  });
  it("reports a child terminated by signal as nonzero", async () => {
    expect(await runChild(process.execPath, ["-e", "process.kill(process.pid,'SIGTERM')"], process.env)).toBe(143);
  });
  it("removes its signal handlers after each completed child", async () => {
    const before = [process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")];
    expect(await runChild(process.execPath, ["-e", "process.exit(0)"], process.env)).toBe(0);
    expect([process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")]).toEqual(before);
  });
  it.each(["SIGINT", "SIGTERM"] as const)("forwards parent %s, waits for child close, then permits owned cleanup", async (signal) => {
    const childModulePath = fileURLToPath(new URL("../../scripts/run-child.mjs", import.meta.url));
    const childCode = `process.on('${signal}',()=>{process.stdout.write('CHILD_STOPPED\\n');process.exit(0)});process.stdout.write('READY\\n');setInterval(()=>{},1000)`;
    const wrapper = spawn(process.execPath, ["--input-type=module", "-e", `
      import {runChild} from ${JSON.stringify(childModulePath)};
      let code;
      try {code=await runChild(process.execPath,['-e',${JSON.stringify(childCode)}],process.env)}
      finally {process.stdout.write('CLEANUP_AFTER_CLOSE\\n')}
      process.exit(code);
    `], { stdio: ["ignore", "pipe", "pipe"] });
    let output = ""; let sent = false;
    wrapper.stdout.on("data", (data: Buffer) => {
      output += data.toString();
      if (!sent && output.includes("READY")) { sent = true; wrapper.kill(signal); }
    });
    const watchdog = setTimeout(() => wrapper.kill("SIGKILL"), 3000);
    try {
      const code = await new Promise<number | null>((resolve, reject) => { wrapper.once("error", reject); wrapper.once("close", resolve); });
      expect(code).toBe(signal === "SIGTERM" ? 143 : 130);
      expect(output).toBe("READY\nCHILD_STOPPED\nCLEANUP_AFTER_CLOSE\n");
    } finally { clearTimeout(watchdog); if (wrapper.exitCode === null) wrapper.kill("SIGKILL"); }
  });
});
