import { randomUUID } from "node:crypto";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { spawn, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, vi } from "vitest";
import { PgRetentionRepository } from "../../../src/server/lifecycle/projection";
import { runPhysicalCleanupBatch, type PhysicalCleanupBackend } from "../../../src/worker/deletion/purge";
import { photosFixture } from "./fixture";

vi.mock("server-only", () => ({}));
const now = "2026-01-01T00:00:00.000001Z";
const options = { allowNonSecurity: true, now: () => now } as const;

async function waitForLine(child: ChildProcess, expected: string) {
  let stderr = "";
  child.stderr?.on("data", (chunk) => { stderr += String(chunk); });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`CHILD_TIMEOUT: ${stderr}`)), 15_000);
    child.once("error", reject);
    child.once("exit", (code, signal) => reject(new Error(`CHILD_EXITED_${code}_${signal}: ${stderr}`)));
    child.stdout?.on("data", (chunk) => {
      if (!String(chunk).includes(expected)) return;
      clearTimeout(timer);
      resolve();
    });
  });
}

async function kill(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  child.kill("SIGKILL");
  await exited;
}

async function retentionReady(f: Awaited<ReturnType<typeof photosFixture>>) {
  await f.db.c.query(`INSERT INTO "${f.db.schema}_guard".command VALUES($1,'RetentionSweep.v1','SUBJECT_EFFECT',1)`, [f.role]);
  await f.db.c.query(`GRANT EXECUTE ON FUNCTION retention_claim_cleanup_v1(integer),retention_finish_cleanup_v1(uuid,uuid,bigint,boolean,text),retention_finish_object_cleanup_verified_v1(uuid,uuid,bigint),retention_authorize_object_cleanup_v1(uuid,uuid,bigint) TO "${f.role}"`);
}

async function expirePendingOrRunning(f: Awaited<ReturnType<typeof photosFixture>>) {
  await f.db.c.query('ALTER TABLE "PhysicalCleanupQueue" DISABLE TRIGGER guard_admit');
  await f.db.c.query("UPDATE \"PhysicalCleanupQueue\" SET next_attempt=clock_timestamp()-interval '1 second',lease_until=CASE WHEN state='RUNNING' THEN clock_timestamp()-interval '1 second' ELSE NULL END WHERE state IN ('PENDING','RUNNING')");
  await f.db.c.query('ALTER TABLE "PhysicalCleanupQueue" ENABLE TRIGGER guard_admit');
}

function childEnv(f: Awaited<ReturnType<typeof photosFixture>>) {
  return {
    ...process.env,
    NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --conditions=react-server`.trim(),
    CHILD_DB: f.runtimeConnectionString,
    CHILD_SCHEMA: f.db.schema,
  };
}

test("a saved-photo child can die immediately after commit and the durable opaque queue later removes every version", async () => {
  const photoId = randomUUID();
  const f = await photosFixture({ seed: async (c, ids) => {
    await c.query(`INSERT INTO "ListingPhoto"(id,listing_id,object_key,position,label,etag,byte_size,finalized_at)
      VALUES($1,$2,$3,0,'save-death','fixture-etag',4,'2026-01-01')`, [photoId, ids.listing, `fixture-final-${photoId}`]);
  } });
  let child: ChildProcess | undefined;
  try {
    await retentionReady(f);
    // Kill the actual worker, not tsx's wrapper (which leaves its Node child
    // orphaned and can retain pools/leases after the supposed process death).
    child = spawn(process.execPath, ["--import", "tsx", fileURLToPath(new URL("./helpers/save-process-child.ts", import.meta.url))], {
      env: { ...childEnv(f), CHILD_LISTING: f.ids.listing, CHILD_SELLER: f.ids.seller, CHILD_SESSION: f.session, CHILD_KEY: randomUUID() },
      stdio: ["ignore", "pipe", "pipe"],
    });
    await waitForLine(child, "COMMITTED");
    await kill(child);
    child = undefined;

    const [queue] = (await f.db.c.query<{ id: string; state: string; attempts: number; fence: string }>(
      'SELECT id,state,attempts,fence::text FROM "PhysicalCleanupQueue" WHERE opaque_ref=$1', [photoId],
    )).rows;
    expect(queue).toEqual(expect.objectContaining({ state: "PENDING", attempts: 0, fence: "0" }));
    expect((await f.db.c.query('SELECT count(*)::int n FROM "ListingPhoto" WHERE id=$1', [photoId])).rows[0].n).toBe(0);
    expect((await f.db.c.query(`SELECT count(*)::int n FROM "MutationReceipt" WHERE command='ListingPhotosSave.v1'`)).rows[0].n).toBe(1);

    const versions = new Set(["legacy", "current"]);
    const repository = new PgRetentionRepository(f.pool);
    const backend: PhysicalCleanupBackend = {
      evidence: "NON_SECURITY_TEST_DOUBLE", readiness: async () => true,
      remove: async (job, nonce) => {
        expect(job.id).toBe(queue!.id);
        versions.clear();
        return { id: job.id, opaque_ref: job.opaque_ref, kind: job.kind, nonce, deleted: true, observed_at: now, proof: "SYNTHETIC_ALL_VERSION_ABSENCE" };
      },
      verify: async () => versions.size === 0,
    };
    expect(await runPhysicalCleanupBatch(repository, backend, 1, options)).toMatchObject({ claimed: 1, completed: 1, failed: 0 });
    expect((await f.db.c.query('SELECT id,state,attempts,fence::text FROM "PhysicalCleanupQueue" WHERE id=$1', [queue!.id])).rows)
      .toEqual([{ id: queue!.id, state: "DONE", attempts: 1, fence: "1" }]);
  } finally {
    if (child) await kill(child).catch(() => {});
    await f.close();
  }
}, 30000);

test("a cleanup process killed during multi-version deletion leaves a residual set for higher-fence reclaim", async () => {
  const photoId = randomUUID();
  const f = await photosFixture({ seed: async (c, ids) => {
    await c.query(`INSERT INTO "ListingPhoto"(id,listing_id,object_key,position,label,etag,byte_size,finalized_at)
      VALUES($1,$2,$3,0,'worker-death','fixture-etag',4,'2026-01-01')`, [photoId, ids.listing, `fixture-final-${photoId}`]);
  } });
  const inventory = join(process.env.TMPDIR ?? process.cwd(), `f3-inventory-${randomUUID()}.json`);
  let child: ChildProcess | undefined;
  try {
    await retentionReady(f);
    await f.service.save(f.ids.listing, { expected_version: 0, photos: [], idempotency_key: randomUUID() });
    await writeFile(inventory, JSON.stringify([{ handle: photoId, version: "legacy" }, { handle: photoId, version: "current" }]));
    child = spawn(process.execPath, ["--import", "tsx", fileURLToPath(new URL("./helpers/cleanup-process-child.ts", import.meta.url))], {
      env: { ...childEnv(f), CHILD_INVENTORY: inventory }, stdio: ["ignore", "pipe", "pipe"],
    });
    await waitForLine(child, "PARTIAL_DELETE");
    await kill(child);
    child = undefined;
    expect(JSON.parse(await readFile(inventory, "utf8"))).toEqual([{ handle: photoId, version: "current" }]);
    expect((await f.db.c.query('SELECT state,attempts,fence::text FROM "PhysicalCleanupQueue" WHERE opaque_ref=$1', [photoId])).rows)
      .toEqual([{ state: "RUNNING", attempts: 1, fence: "1" }]);

    await expirePendingOrRunning(f);
    const repository = new PgRetentionRepository(f.pool);
    const backend: PhysicalCleanupBackend = {
      evidence: "NON_SECURITY_TEST_DOUBLE", readiness: async () => true,
      remove: async (job, nonce) => {
        const residual = JSON.parse(await readFile(inventory, "utf8")) as { handle: string; version: string }[];
        expect(residual).toEqual([{ handle: job.opaque_ref, version: "current" }]);
        await writeFile(inventory, "[]");
        return { id: job.id, opaque_ref: job.opaque_ref, kind: job.kind, nonce, deleted: true, observed_at: now, proof: "SYNTHETIC_FRESH_RESIDUAL_ABSENCE" };
      },
      verify: async () => (JSON.parse(await readFile(inventory, "utf8")) as unknown[]).length === 0,
    };
    expect(await runPhysicalCleanupBatch(repository, backend, 1, options)).toMatchObject({ claimed: 1, completed: 1, failed: 0 });
    expect((await f.db.c.query('SELECT state,attempts,fence::text FROM "PhysicalCleanupQueue" WHERE opaque_ref=$1', [photoId])).rows)
      .toEqual([{ state: "DONE", attempts: 2, fence: "2" }]);
  } finally {
    if (child) await kill(child).catch(() => {});
    await unlink(inventory).catch(() => {});
    await f.close();
  }
}, 30000);

test("adapter observations reject duplicate, foreign and ambiguous inventories before deleting residual versions", async () => {
  const photoId = randomUUID();
  const f = await photosFixture({ seed: async (c, ids) => {
    await c.query(`INSERT INTO "ListingPhoto"(id,listing_id,object_key,position,label,etag,byte_size,finalized_at)
      VALUES($1,$2,$3,0,'inventory','fixture-etag',4,'2026-01-01')`, [photoId, ids.listing, `fixture-final-${photoId}`]);
  } });
  try {
    await retentionReady(f);
    await f.service.save(f.ids.listing, { expected_version: 0, photos: [], idempotency_key: randomUUID() });
    const repository = new PgRetentionRepository(f.pool);
    const residual = new Set(["legacy", "current"]);
    const modes = ["duplicate", "foreign", "ambiguous", "complete"] as const;
    let attempt = 0;
    const backend: PhysicalCleanupBackend = {
      evidence: "NON_SECURITY_TEST_DOUBLE", readiness: async () => true,
      remove: async (job, nonce) => {
        const mode = modes[attempt++]!;
        const observed = mode === "duplicate"
          ? [{ handle: job.opaque_ref, version: "legacy" }, { handle: job.opaque_ref, version: "legacy" }]
          : mode === "foreign"
            ? [{ handle: randomUUID(), version: "legacy" }]
            : mode === "ambiguous"
              ? [{ handle: job.opaque_ref, version: "legacy" }, { handle: job.opaque_ref, version: "legacy-alias" }]
              : [...residual].map((version) => ({ handle: job.opaque_ref, version }));
        const unique = new Set(observed.map((item) => item.version.replace("-alias", "")));
        if (observed.some((item) => item.handle !== job.opaque_ref) || unique.size !== observed.length) throw new Error(`INVENTORY_${mode.toUpperCase()}`);
        residual.clear();
        return { id: job.id, opaque_ref: job.opaque_ref, kind: job.kind, nonce, deleted: true, observed_at: now, proof: "SYNTHETIC_COMPLETE_BOUND_INVENTORY" };
      },
      verify: async () => residual.size === 0,
    };
    for (const mode of modes) {
      const result = await runPhysicalCleanupBatch(repository, backend, 1, options);
      expect(result).toMatchObject(mode === "complete" ? { completed: 1, failed: 0 } : { completed: 0, failed: 1 });
      if (mode !== "complete") {
        expect([...residual]).toEqual(["legacy", "current"]);
        await expirePendingOrRunning(f);
      }
    }
    expect((await f.db.c.query('SELECT state,attempts,fence::text FROM "PhysicalCleanupQueue" WHERE opaque_ref=$1', [photoId])).rows)
      .toEqual([{ state: "DONE", attempts: 4, fence: "4" }]);
  } finally { await f.close(); }
}, 30000);
