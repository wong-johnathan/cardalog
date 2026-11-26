import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { expect, test, vi } from "vitest";
import { PgRetentionRepository } from "../../../src/server/lifecycle/projection";
import { runPhysicalCleanupReplay, type PhysicalCleanupBackend } from "../../../src/worker/deletion/purge";
import { photosFixture } from "./fixture";

vi.mock("server-only", () => ({}));
const now = "2026-01-01T00:00:00.000001Z";

test("operator-only quarantine replay preserves identity and attempts with one audited exceptional generation", async () => {
  const photoId = randomUUID();
  const f = await photosFixture({ seed: async (c, ids) => {
    await c.query(`INSERT INTO "ListingPhoto"(id,listing_id,object_key,position,label,etag,byte_size,finalized_at)
      VALUES($1,$2,$3,0,'replay','fixture-etag',4,'2026-01-01')`, [photoId, ids.listing, `fixture-final-${photoId}`]);
  } });
  const operator = `or_${randomUUID().replaceAll("-", "")}`;
  const password = randomBytes(24).toString("hex");
  let pool: pg.Pool | undefined;
  try {
    await f.service.save(f.ids.listing, { expected_version: 0, photos: [], idempotency_key: randomUUID() });
    const queue = (await f.db.c.query<{ id:string }>('SELECT id FROM "PhysicalCleanupQueue" WHERE opaque_ref=$1', [photoId])).rows[0]!;
    await f.db.c.query(`CREATE ROLE "${operator}" LOGIN PASSWORD '${password}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`);
    await f.db.c.query(`INSERT INTO "${f.db.schema}_guard".command VALUES($1,'PhysicalCleanupReplay.v1','SUBJECT_EFFECT',1)`, [operator]);
    await f.db.c.query(`GRANT USAGE ON SCHEMA "${f.db.schema}" TO "${operator}"`);
    await f.db.c.query(`GRANT EXECUTE ON FUNCTION retention_replay_object_cleanup_v1(uuid,bigint,uuid,text),retention_authorize_object_cleanup_v1(uuid,uuid,bigint),retention_authorize_object_cleanup_v2(uuid,uuid,bigint),retention_finish_cleanup_v1(uuid,uuid,bigint,boolean,text),retention_finish_object_cleanup_verified_v1(uuid,uuid,bigint),retention_finish_pending_upload_cleanup_verified_v1(uuid,uuid,bigint) TO "${operator}"`);
    await f.db.c.query('ALTER TABLE "PhysicalCleanupQueue" DISABLE TRIGGER guard_admit');
    await f.db.c.query("UPDATE \"PhysicalCleanupQueue\" SET state='QUARANTINED',attempts=5,fence=5,run_id=NULL,lease_until=NULL,last_error='UNAVAILABLE' WHERE id=$1", [queue.id]);
    await f.db.c.query('ALTER TABLE "PhysicalCleanupQueue" ENABLE TRIGGER guard_admit');

    await expect(f.pool.query('SELECT retention_replay_object_cleanup_v1($1,$2,$3,$4)', [queue.id, "5", randomUUID(), "ADAPTER_RECOVERED"])).rejects.toThrow();
    await expect(f.pool.query('UPDATE "PhysicalCleanupQueue" SET state=\'PENDING\' WHERE id=$1', [queue.id])).rejects.toThrow();

    const url = new URL(process.env.TEST_DATABASE_URL!); url.username = operator; url.password = password;
    pool = new pg.Pool({ connectionString: url.toString(), options: `-c search_path=${f.db.schema}` });
    const repository = new PgRetentionRepository(pool);
    await expect(pool.query('SELECT retention_replay_object_cleanup_v1($1,$2,$3,$4)', [queue.id, "5", randomUUID(), "free text"])).rejects.toThrow();
    await expect(pool.query('UPDATE "PhysicalCleanupQueue" SET state=\'PENDING\' WHERE id=$1', [queue.id])).rejects.toThrow();
    const requestId = randomUUID();
    const first = await repository.replayObjectCleanup({ id: queue.id, expected_fence: "5", request_id: requestId, reason: "ADAPTER_RECOVERED" });
    const recovered = await repository.replayObjectCleanup({ id: queue.id, expected_fence: "5", request_id: requestId, reason: "ADAPTER_RECOVERED" });
    expect(recovered).toEqual(first);
    expect(first).toMatchObject({ id: queue.id, opaque_ref: photoId, state: "RUNNING", attempts: 5, fence: "6" });
    expect((await f.db.c.query('SELECT request_id,queue_id,prior_fence::text,replay_fence::text,run_id,actor,reason FROM "PhysicalCleanupReplayAudit"')).rows)
      .toEqual([{ request_id: requestId, queue_id: queue.id, prior_fence: "5", replay_fence: "6", run_id: first.run_id, actor: operator, reason: "ADAPTER_RECOVERED" }]);
    await expect(repository.replayObjectCleanup({ id: queue.id, expected_fence: "5", request_id: randomUUID(), reason: "ADAPTER_RECOVERED" })).rejects.toThrow();

    const backend: PhysicalCleanupBackend = {
      evidence: "NON_SECURITY_TEST_DOUBLE", readiness: async () => true,
      remove: async (job, nonce) => ({ id: job.id, opaque_ref: job.opaque_ref, kind: job.kind, nonce, deleted: true, observed_at: now, proof: "SYNTHETIC_COMPLETE_ABSENCE" }),
      verify: async () => true,
    };
    expect(await runPhysicalCleanupReplay(repository, backend, { id: queue.id, expected_fence: "5", request_id: requestId, reason: "ADAPTER_RECOVERED" }, { allowNonSecurity: true, now: () => now }))
      .toMatchObject({ claimed: 1, completed: 1, failed: 0 });
    expect((await f.db.c.query('SELECT state,attempts,fence::text,opaque_ref FROM "PhysicalCleanupQueue" WHERE id=$1', [queue.id])).rows)
      .toEqual([{ state: "DONE", attempts: 5, fence: "6", opaque_ref: photoId }]);
    expect((await f.db.c.query('SELECT count(*)::int n FROM "PhysicalCleanupReplayAudit"')).rows[0].n).toBe(1);
    await expect(pool.query('UPDATE "PhysicalCleanupReplayAudit" SET reason=\'INVENTORY_RECONCILED\' WHERE request_id=$1', [requestId])).rejects.toThrow();
    await f.db.c.query(`INSERT INTO "${f.db.schema}_guard".command VALUES($1,'RetentionSweep.v1','SUBJECT_EFFECT',1)`, [f.role]);
    await f.db.c.query(`GRANT EXECUTE ON FUNCTION retention_claim_cleanup_v1(integer) TO "${f.role}"`);
    expect(await new PgRetentionRepository(f.pool).claimCleanup(1)).toEqual([]);
  } finally {
    await pool?.end();
    await f.db.c.query(`DROP OWNED BY "${operator}"`).catch(() => {});
    await f.db.c.query(`DROP ROLE IF EXISTS "${operator}"`).catch(() => {});
    await f.close();
  }
}, 30000);
