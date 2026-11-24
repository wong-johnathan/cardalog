import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { expect, test, vi } from "vitest";
import { PgRetentionRepository } from "../../../src/server/lifecycle/projection";
import { runPhysicalCleanupBatch, type PhysicalCleanupBackend } from "../../../src/worker/deletion/purge";
import { photosFixture } from "./fixture";

vi.mock("server-only", () => ({}));

const now = "2026-01-01T00:00:00.000001Z";
const options = { allowNonSecurity: true, now: () => now } as const;

test("saved removals authorize opaque all-version cleanup and fail closed until complete inventory is available", async () => {
  const photoIds = Array.from({ length: 11 }, () => randomUUID());
  const f = await photosFixture({ seed: async (c, ids) => {
    for (const [position, photoId] of photoIds.entries()) {
      await c.query(`INSERT INTO "ListingPhoto"(id,listing_id,object_key,position,label,etag,byte_size,finalized_at)
        VALUES($1,$2,$3,$4,$5,'fixture-etag',4,'2026-01-01')`,
      [photoId, ids.listing, `fixture-final-${photoId}`, position, `photo-${position}`]);
    }
  } });
  try {
    await f.db.c.query(`INSERT INTO "${f.db.schema}_guard".command VALUES($1,'RetentionSweep.v1','SUBJECT_EFFECT',1)`, [f.role]);
    await f.db.c.query(`GRANT EXECUTE ON FUNCTION retention_claim_cleanup_v1(integer),retention_finish_cleanup_v1(uuid,uuid,bigint,boolean,text),retention_finish_object_cleanup_verified_v1(uuid,uuid,bigint),retention_authorize_object_cleanup_v1(uuid,uuid,bigint) TO "${f.role}"`);
    await f.service.save(f.ids.listing, { expected_version: 0, photos: [], idempotency_key: randomUUID() });

    const repository = new PgRetentionRepository(f.pool);
    const modes = new Map<string, string>(photoIds.map((id, index) => [id, ["legacy", "current", "both", "duplicate", "absent", "unavailable", "partial", "stale", "truncated", "ambiguous", "unknown"][index]!]));
    const versions = new Map<string, Set<string>>(photoIds.map((id, index) => [id,
      new Set(index === 0 ? ["legacy"] : index === 1 ? ["current"] : index === 4 ? [] : ["legacy", "current"]),
    ]));
    const deleted = new Map<string, string[]>();
    const backend: PhysicalCleanupBackend = {
      evidence: "NON_SECURITY_TEST_DOUBLE",
      readiness: async () => true,
      remove: async (job, nonce) => {
        const mode = modes.get(job.opaque_ref);
        if (["unavailable", "partial", "stale", "truncated", "ambiguous", "unknown"].includes(mode ?? "")) throw new Error(`INVENTORY_${mode}`);
        const found = [...(versions.get(job.opaque_ref) ?? [])];
        deleted.set(job.opaque_ref, [...new Set(found)]);
        versions.set(job.opaque_ref, new Set());
        return { id: job.id, opaque_ref: job.opaque_ref, kind: job.kind, nonce, deleted: true, observed_at: now, proof: "SYNTHETIC_COMPLETE_INVENTORY" };
      },
      verify: async (receipt) => versions.get(receipt.opaque_ref)?.size === 0,
    };

    expect(await runPhysicalCleanupBatch(repository, backend, 15, options)).toMatchObject({ claimed: 11, completed: 5, failed: 6 });
    expect([...deleted.keys()].sort()).toEqual(photoIds.slice(0, 5).sort());
    expect(deleted.get(photoIds[2]!)).toEqual(["legacy", "current"]);
    expect(deleted.get(photoIds[3]!)).toEqual(["legacy", "current"]);
    expect(deleted.get(photoIds[4]!)).toEqual([]);
    expect((await f.db.c.query("SELECT state,count(*)::int n FROM \"PhysicalCleanupQueue\" GROUP BY state ORDER BY state")).rows)
      .toEqual([{ state: "DONE", n: 5 }, { state: "PENDING", n: 6 }]);

    await f.db.c.query('ALTER TABLE "PhysicalCleanupQueue" DISABLE TRIGGER guard_admit');
    await f.db.c.query("UPDATE \"PhysicalCleanupQueue\" SET next_attempt=clock_timestamp()-interval '1 second' WHERE state='PENDING'");
    await f.db.c.query('ALTER TABLE "PhysicalCleanupQueue" ENABLE TRIGGER guard_admit');
    for (const id of photoIds.slice(5)) modes.set(id, "both");
    expect(await runPhysicalCleanupBatch(repository, backend, 15, options)).toMatchObject({ claimed: 6, completed: 6, failed: 0 });
    expect((await f.db.c.query("SELECT state,count(*)::int n,min(fence)::text min_fence,max(fence)::text max_fence FROM \"PhysicalCleanupQueue\" GROUP BY state")).rows)
      .toEqual([{ state: "DONE", n: 11, min_fence: "1", max_fence: "2" }]);
  } finally { await f.close(); }
}, 30000);

test("a killed cleanup claimant leaves committed work discoverable for higher-fence replay", async () => {
  const photoId = randomUUID();
  const f = await photosFixture({ seed: async (c, ids) => {
    await c.query(`INSERT INTO "ListingPhoto"(id,listing_id,object_key,position,label,etag,byte_size,finalized_at)
      VALUES($1,$2,$3,0,'kill-window','fixture-etag',4,'2026-01-01')`, [photoId, ids.listing, `fixture-final-${photoId}`]);
  } });
  try {
    await f.db.c.query(`INSERT INTO "${f.db.schema}_guard".command VALUES($1,'RetentionSweep.v1','SUBJECT_EFFECT',1)`, [f.role]);
    await f.db.c.query(`GRANT EXECUTE ON FUNCTION retention_claim_cleanup_v1(integer),retention_finish_cleanup_v1(uuid,uuid,bigint,boolean,text),retention_finish_object_cleanup_verified_v1(uuid,uuid,bigint),retention_authorize_object_cleanup_v1(uuid,uuid,bigint) TO "${f.role}"`);
    await f.service.save(f.ids.listing, { expected_version: 0, photos: [], idempotency_key: randomUUID() });

    const script = `import pg from 'pg';const c=new pg.Client({connectionString:process.env.CHILD_DB});await c.connect();await c.query('SET search_path TO "${f.db.schema}"');const r=await c.query('SELECT retention_claim_cleanup_v1(1)');if(r.rowCount!==1)process.exit(2);process.stdout.write('CLAIMED\\n');setInterval(()=>{},1000);`;
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
      env: { ...process.env, CHILD_DB: f.runtimeConnectionString }, stdio: ["ignore", "pipe", "pipe"],
    });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("CHILD_CLAIM_TIMEOUT")), 10_000);
      child.once("error", reject);
      child.stdout.once("data", (chunk) => {
        if (!String(chunk).includes("CLAIMED")) return reject(new Error("CHILD_CLAIM_FAILED"));
        clearTimeout(timer); resolve();
      });
    });
    child.kill("SIGKILL");
    await new Promise<void>((resolve) => child.once("exit", () => resolve()));
    expect((await f.db.c.query('SELECT state,fence::text,attempts FROM "PhysicalCleanupQueue" WHERE opaque_ref=$1', [photoId])).rows)
      .toEqual([{ state: "RUNNING", fence: "1", attempts: 1 }]);

    await f.db.c.query('ALTER TABLE "PhysicalCleanupQueue" DISABLE TRIGGER guard_admit');
    await f.db.c.query("UPDATE \"PhysicalCleanupQueue\" SET lease_until=clock_timestamp()-interval '1 second' WHERE opaque_ref=$1", [photoId]);
    await f.db.c.query('ALTER TABLE "PhysicalCleanupQueue" ENABLE TRIGGER guard_admit');
    const repository = new PgRetentionRepository(f.pool);
    const backend: PhysicalCleanupBackend = {
      evidence: "NON_SECURITY_TEST_DOUBLE", readiness: async () => true,
      remove: async (job, nonce) => ({ id: job.id, opaque_ref: job.opaque_ref, kind: job.kind, nonce, deleted: true, observed_at: now, proof: "SYNTHETIC_ABSENCE" }),
      verify: async () => true,
    };
    expect(await runPhysicalCleanupBatch(repository, backend, 1, options)).toMatchObject({ claimed: 1, completed: 1, failed: 0 });
    expect((await f.db.c.query('SELECT state,fence::text,attempts FROM "PhysicalCleanupQueue" WHERE opaque_ref=$1', [photoId])).rows)
      .toEqual([{ state: "DONE", fence: "2", attempts: 2 }]);
  } finally { await f.close(); }
}, 30000);
