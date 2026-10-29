import { readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
const base = "9c70e3d191108e66afdce17b8f0d04f094b7dbb4";
const files = execFileSync("git", ["ls-tree", "-r", "--name-only", base, "prisma/migrations"], { encoding: "utf8" }).trim().split("\n").filter(path => path.endsWith("migration.sql") && !path.includes("0024_"));
const migrations = files.map(path => {
  const old = execFileSync("git", ["show", `${base}:${path}`]);
  const now = readFileSync(path);
  if (!old.equals(now)) throw new Error(`CHANGED:${path}`);
  return { path, sha256: createHash("sha256").update(now).digest("hex") };
});
writeFileSync("handoffs/T03-T05-history.json", JSON.stringify({ base, unchanged: migrations.length, migrations }, null, 2) + "\n");
console.log(`Historical migration files byte-identical: ${migrations.length}`);
console.log(migrations.map(row => row.path).join("\n"));
