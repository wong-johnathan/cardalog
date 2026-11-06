import { readFile, writeFile } from "node:fs/promises";
import pg from "pg";
import { PgRetentionRepository } from "../../../../src/server/lifecycle/projection";
import { runPhysicalCleanupBatch, type PhysicalCleanupBackend } from "../../../../src/worker/deletion/purge";

const required = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`MISSING_${name}`);
  return value;
};
const inventoryPath = required("CHILD_INVENTORY");
const pool = new pg.Pool({ connectionString: required("CHILD_DB"), options: `-c search_path=${required("CHILD_SCHEMA")}` });
const repository = new PgRetentionRepository(pool);
const backend: PhysicalCleanupBackend = {
  evidence: "NON_SECURITY_TEST_DOUBLE",
  readiness: async () => true,
  remove: async (job) => {
    const inventory = JSON.parse(await readFile(inventoryPath, "utf8")) as { handle: string; version: string }[];
    const index = inventory.findIndex((item) => item.handle === job.opaque_ref && item.version === "legacy");
    if (index < 0) throw new Error("LEGACY_VERSION_NOT_FOUND");
    inventory.splice(index, 1);
    await writeFile(inventoryPath, JSON.stringify(inventory));
    process.stdout.write("PARTIAL_DELETE\n");
    return new Promise<never>(() => {});
  },
  verify: async () => false,
};

await runPhysicalCleanupBatch(repository, backend, 1, { allowNonSecurity: true });
