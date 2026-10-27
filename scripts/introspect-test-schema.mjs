import { spawnSync } from "node:child_process";
import { withDisposablePostgres } from "./disposable-postgres.mjs";
let code = 0;
try {
  await withDisposablePostgres(process.env, async (url) => {
    for (const args of [["migrate", "deploy"], ["db", "pull"], ["generate"]]) {
      const result = spawnSync("node_modules/.bin/prisma", args, { stdio: "inherit", env: { ...process.env, PRISMA_DATABASE_URL: url } });
      if (result.status !== 0) throw new Error(`Prisma ${args.join(" ")} failed (${result.status})`);
    }
  });
} catch (error) { console.error(error instanceof Error ? error.message : error); code = 2; }
process.exit(code);
