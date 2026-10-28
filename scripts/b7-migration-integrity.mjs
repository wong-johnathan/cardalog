import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
const baseline = "99f986d07e939eff966acfece0536dbc80310f1f";
const paths = execFileSync("git", ["ls-tree", "-r", "--name-only", baseline, "prisma/migrations"], { encoding: "utf8" }).trim().split("\n").filter(p => p.endsWith("/migration.sql"));
const migrations = await Promise.all(paths.map(async path => {
  const bytes = await readFile(path);
  return { path, sha256: createHash("sha256").update(bytes).digest("hex"), unchanged: bytes.equals(execFileSync("git", ["show", `${baseline}:${path}`])) };
}));
if (migrations.length !== 21 || migrations.some(row => !row.unchanged)) throw new Error("historical migration integrity mismatch");
const result = { baseline, historical_migrations: migrations.length, highest_baseline: paths.at(-1), all_byte_identical: true, migrations };
await writeFile(".verification/B7-migration-integrity.json", JSON.stringify(result, null, 2));
console.log(JSON.stringify({ ...result, migrations: undefined }));
