import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { expect, test, vi } from "vitest";
import { PgRetentionRepository } from "../../../src/server/lifecycle/projection";
import { photosFixture } from "./fixture";

vi.mock("server-only", () => ({}));

for (const scenario of ["ordinary-fifth-failure", "operator-replay-failure"] as const) {
  test(`naturally quarantined cleanup remains replayable: ${scenario}`, async () => {
    const photo = randomUUID();
    const f = await photosFixture({ seed: async (c, ids) => {
      await c.query(`INSERT INTO "ListingPhoto"(id,listing_id,object_key,position,label,etag,byte_size,finalized_at)
        VALUES($1,$2,$3,0,'replay','fixture-etag',4,'2026-01-01')`, [photo, ids.listing, `fixture-final-${photo}`]);
    } });
    const operator = `or_${randomUUID().replaceAll("-", "")}`;
    const password = randomBytes(24).toString("hex");
    let pool: pg.Pool | undefined;
    try {
      await f.service.save(f.ids.listing, { expected_version: 0, photos: [], idempotency_key: randomUUID() });
      await f.db.c.query(`INSERT INTO "${f.db.schema}_guard".command VALUES($1,'RetentionSweep.v1','SUBJECT_EFFECT',1)`, [f.role]);
      await f.db.c.query(`GRANT EXECUTE ON FUNCTION retention_claim_cleanup_v1(integer),retention_finish_cleanup_v1(uuid,uuid,bigint,boolean,text),retention_finish_object_cleanup_verified_v1(uuid,uuid,bigint),retention_authorize_object_cleanup_v1(uuid,uuid,bigint) TO "${f.role}"`);
      await f.db.c.query(`CREATE ROLE "${operator}" LOGIN PASSWORD '${password}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`);
      await f.db.c.query(`INSERT INTO "${f.db.schema}_guard".command VALUES($1,'PhysicalCleanupReplay.v1','SUBJECT_EFFECT',1)`, [operator]);
      await f.db.c.query(`GRANT USAGE ON SCHEMA "${f.db.schema}" TO "${operator}"`);
      await f.db.c.query(`GRANT EXECUTE ON FUNCTION retention_replay_object_cleanup_v1(uuid,bigint,uuid,text),retention_authorize_object_cleanup_v1(uuid,uuid,bigint),retention_authorize_object_cleanup_v2(uuid,uuid,bigint),retention_finish_cleanup_v1(uuid,uuid,bigint,boolean,text),retention_finish_object_cleanup_verified_v1(uuid,uuid,bigint),retention_finish_pending_upload_cleanup_verified_v1(uuid,uuid,bigint) TO "${operator}"`);
      const url = new URL(process.env.TEST_DATABASE_URL!);
      url.username = operator;
      url.password = password;
      pool = new pg.Pool({ connectionString: url.toString(), options: `-c search_path=${f.db.schema}` });
      const worker = new PgRetentionRepository(f.pool);
      const replayOperator = new PgRetentionRepository(pool);

      await f.db.c.query('ALTER TABLE "PhysicalCleanupQueue" DISABLE TRIGGER guard_admit');
      await f.db.c.query(`UPDATE "PhysicalCleanupQueue" SET attempts=4,fence=4,next_attempt=clock_timestamp()-interval '1 second'`);
      await f.db.c.query('ALTER TABLE "PhysicalCleanupQueue" ENABLE TRIGGER guard_admit');
      const [job] = await worker.claimCleanup(1);
      expect(job).toBeDefined();
      let fence = job!.fence;
      if (scenario === "ordinary-fifth-failure") {
        await worker.finishCleanup(job!, false, "UNAVAILABLE");
      } else {
        await f.db.c.query('ALTER TABLE "PhysicalCleanupQueue" DISABLE TRIGGER guard_admit');
        await f.db.c.query(`UPDATE "PhysicalCleanupQueue" SET lease_until=clock_timestamp()-interval '1 second',next_attempt=clock_timestamp()-interval '1 second'`);
        await f.db.c.query('ALTER TABLE "PhysicalCleanupQueue" ENABLE TRIGGER guard_admit');
        expect(await worker.claimCleanup(1)).toEqual([]);
        const replay = await replayOperator.replayObjectCleanup({ id: job!.id, expected_fence: fence, request_id: randomUUID(), reason: "ADAPTER_RECOVERED" });
        fence = replay.fence;
        await replayOperator.finishCleanup(replay, false, "UNAVAILABLE");
      }

      const terminal = (await f.db.c.query('SELECT state,attempts,fence::text,run_id,lease_until,last_error,opaque_ref,cutoff FROM "PhysicalCleanupQueue" WHERE id=$1', [job!.id])).rows[0]!;
      expect(terminal).toMatchObject({ state: "QUARANTINED", attempts: 5, fence, run_id: null, lease_until: null, last_error: "UNAVAILABLE", opaque_ref: photo });
      expect(await worker.claimCleanup(1)).toEqual([]);
      const requestId = randomUUID();
      const input = { id: job!.id, expected_fence: fence, request_id: requestId, reason: "ADAPTER_RECOVERED" as const };
      let recovered;
      if (scenario === "operator-replay-failure") {
        const competing = await Promise.allSettled([
          replayOperator.replayObjectCleanup(input),
          replayOperator.replayObjectCleanup({ ...input, request_id: randomUUID() }),
        ]);
        expect(competing.filter((result) => result.status === "fulfilled")).toHaveLength(1);
        expect(competing.filter((result) => result.status === "rejected")).toHaveLength(1);
        recovered = competing.find((result) => result.status === "fulfilled")!.value;
      } else {
        recovered = await replayOperator.replayObjectCleanup(input);
      }
      expect(recovered).toMatchObject({ id: job!.id, state: "RUNNING", attempts: 5, opaque_ref: photo });
      expect(recovered.fence).toBe(String(BigInt(fence) + 1n));
      expect((await f.db.c.query('SELECT cutoff FROM "PhysicalCleanupQueue" WHERE id=$1', [job!.id])).rows[0].cutoff).toEqual(terminal.cutoff);
      const winningRequest = (await f.db.c.query<{ request_id: string }>('SELECT request_id FROM "PhysicalCleanupReplayAudit" WHERE run_id=$1', [recovered.run_id])).rows[0]!.request_id;
      expect(await replayOperator.replayObjectCleanup({ ...input, request_id: winningRequest })).toEqual(recovered);
      expect((await f.db.c.query('SELECT count(*)::int n FROM "PhysicalCleanupReplayAudit" WHERE queue_id=$1', [job!.id])).rows[0].n).toBe(scenario === "ordinary-fifth-failure" ? 1 : 2);
    } finally {
      await pool?.end();
      await f.db.c.query(`DROP OWNED BY "${operator}"`).catch(() => {});
      await f.db.c.query(`DROP ROLE IF EXISTS "${operator}"`).catch(() => {});
      await f.close();
    }
  }, 30000);
}
