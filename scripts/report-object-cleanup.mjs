import { spawnSync } from "node:child_process";

if (!process.execArgv.includes("--conditions=react-server")) {
  const child = spawnSync(process.execPath, ["--conditions=react-server", import.meta.filename, ...process.argv.slice(2)], {
    env: process.env,
    stdio: "inherit",
  });
  process.exitCode = child.status ?? 3;
} else {
  const connectionString = process.env.CARDALOG_CLEANUP_REPORT_DATABASE_URL;
  if (!connectionString) {
    process.stderr.write("REPORT_UNAVAILABLE\n");
    process.exitCode = 3;
  } else {
    const [{ default: pg }, { runObjectCleanupReport }] = await Promise.all([
      import("pg"),
      import("../src/server/lifecycle/cleanup-report.ts"),
    ]);
    const pool = new pg.Pool({ connectionString, max: 1 });
    try {
      const result = await runObjectCleanupReport(pool);
      if ("report" in result) process.stdout.write(`${JSON.stringify(result.report)}\n`);
      else process.stderr.write("REPORT_UNAVAILABLE\n");
      process.exitCode = result.exitCode;
    } catch {
      process.stderr.write("REPORT_UNAVAILABLE\n");
      process.exitCode = 3;
    } finally {
      await pool.end().catch(() => undefined);
    }
  }
}
