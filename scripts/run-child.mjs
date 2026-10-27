import { spawn } from "node:child_process";
import { constants } from "node:os";

// Await close (not exit) so inherited streams finish before owned PostgreSQL cleanup.
// The caller must await this function inside its disposable-resource try/finally.
export function runChild(binary, args, env) {
  return new Promise((resolve) => {
    const child = spawn(binary, args, { stdio: "inherit", env });
    let spawnFailed = false;
    let interrupted;
    const forward = (signal) => { interrupted = signal; child.kill(signal); };
    const onInt = () => forward("SIGINT");
    const onTerm = () => forward("SIGTERM");
    process.on("SIGINT", onInt);
    process.on("SIGTERM", onTerm);
    child.once("error", (error) => {
      spawnFailed = true;
      console.error(`BLOCKED: child could not execute (${error.code})`);
    });
    child.once("close", (code, signal) => {
      process.off("SIGINT", onInt);
      process.off("SIGTERM", onTerm);
      const terminalSignal = signal ?? interrupted;
      resolve(spawnFailed ? 2 : terminalSignal ? 128 + (constants.signals[terminalSignal] ?? 0) : code ?? 2);
    });
  });
}
