import { randomUUID } from "node:crypto";
import { expect, test, vi } from "vitest";
import { jpeg, photosFixture } from "./fixture";
import { PhotosService, type ObjectProbe } from "../../../src/server/photos/service";

vi.mock("server-only", () => ({}));

type Fixture = Awaited<ReturnType<typeof photosFixture>>;
type DbError = { code?: string; message?: string };

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function snapshot(f: Fixture) {
  const [row] = (await f.db.c.query(`SELECT
    (SELECT count(*)::int FROM "ListingPhoto") photos,
    (SELECT count(*)::int FROM "PhysicalCleanupQueue") queues,
    (SELECT count(*)::int FROM "PhysicalCleanupPendingUploadBarrier") barriers,
    (SELECT count(*)::int FROM "MutationReceipt") receipts,
    (SELECT version FROM "Listing" WHERE id=$1) listing_version,
    (SELECT version FROM "StockVersion" WHERE user_id=$2 AND variant_id=$3) stock_version`,
  [f.ids.listing, f.ids.seller, f.ids.variant])).rows;
  return row;
}

async function fullSnapshot(f: Fixture) {
  const tables = ["Listing", "StockVersion", "ListingPhoto", "PhysicalCleanupQueue", "PhysicalCleanupPendingUploadBarrier", "MutationReceipt"];
  const result: Record<string, unknown[]> = {};
  for (const table of tables) {
    result[table] = (await f.db.c.query(`SELECT to_jsonb(t) value FROM "${table}" t ORDER BY to_jsonb(t)::text`)).rows.map((row) => row.value);
  }
  return result;
}

async function expectDatabaseError(action: () => Promise<unknown>, code: string, message: string) {
  let error: DbError | undefined;
  try { await action(); } catch (caught) { error = caught as DbError; }
  expect(error?.code).toBe(code);
  expect(error?.message).toContain(message);
}

async function reconcileSql(f: Fixture, args: unknown[], readOnly = true) {
  const client = await f.pool.connect();
  try {
    await client.query(`BEGIN TRANSACTION ISOLATION LEVEL READ COMMITTED ${readOnly ? "READ ONLY" : "READ WRITE"}`);
    return await client.query(
      "SELECT listing_photo_reconcile_v1($1::uuid,$2::uuid,$3::uuid,$4::jsonb) value",
      args,
    );
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    client.release();
  }
}

test("reconcile direct entry uses one restricted connection and rejects malformed, unregistered, unauthorized and non-read-only calls without effects", async () => {
  const f = await photosFixture();
  try {
    const before = await snapshot(f);
    const legal = [f.ids.seller, f.session, f.ids.listing, JSON.stringify({ photo_ids: [], mutation: null })];
    const control = await reconcileSql(f, legal);
    expect(control.rows[0].value).toMatchObject({ listing_id: f.ids.listing, selected: [], mutation: null });

    const malformed: unknown[][] = [
      [null, f.session, f.ids.listing, legal[3]],
      [f.ids.seller, null, f.ids.listing, legal[3]],
      [f.ids.seller, f.session, null, legal[3]],
      [f.ids.seller, f.session, f.ids.listing, null],
      [f.ids.seller, f.session, f.ids.listing, JSON.stringify({ photo_ids: [], mutation: null, extra: true })],
      [f.ids.seller, f.session, f.ids.listing, JSON.stringify({ photo_ids: ["ffffffff-ffff-ffff-ffff-ffffffffffff", "00000000-0000-0000-0000-000000000000"], mutation: null })],
      [f.ids.seller, f.session, f.ids.listing, JSON.stringify({ photo_ids: [], mutation: { command: "forged", idempotency_key: "x" } })],
    ];
    for (const args of malformed) {
      await expectDatabaseError(() => reconcileSql(f, args), "22023", "PHOTO_RECONCILE_INPUT");
      expect(await snapshot(f)).toEqual(before);
    }
    await expectDatabaseError(() => reconcileSql(f, legal, false), "22023", "PHOTO_RECONCILE_INPUT");

    await f.db.c.query(`DELETE FROM "${f.db.schema}_guard".command WHERE login=$1 AND command='ListingPhotoReconcile.v1'`, [f.role]);
    await expectDatabaseError(() => reconcileSql(f, legal), "22023", "PHOTO_RECONCILE_INPUT");
    await f.db.c.query(`INSERT INTO "${f.db.schema}_guard".command VALUES($1,'ListingPhotoReconcile.v1','LISTING',1)`, [f.role]);

    await expectDatabaseError(() => reconcileSql(f, [f.ids.buyer, f.session, f.ids.listing, legal[3]]), "42501", "NOT_FOUND");
    await expectDatabaseError(() => reconcileSql(f, [f.ids.seller, randomUUID(), f.ids.listing, legal[3]]), "42501", "NOT_FOUND");
    await expectDatabaseError(() => reconcileSql(f, [f.ids.seller, f.session, randomUUID(), legal[3]]), "42501", "NOT_FOUND");
    expect(await snapshot(f)).toEqual(before);
  } finally { await f.close(); }
});

test("restricted runtime cannot call pending retire out of context or forge raw photo, queue, barrier, receipt, and function boundaries", async () => {
  const f = await photosFixture();
  try {
    const pending = await f.service.presign({ listing_id: f.ids.listing, content_type: "image/jpeg", size_bytes: jpeg(8).byteLength, idempotency_key: randomUUID() });
    const before = await snapshot(f);
    const client = await f.pool.connect();
    try {
      await client.query("BEGIN");
      await expectDatabaseError(
        () => client.query("SELECT listing_photo_pending_retire_v1($1::uuid,$2::uuid,$3::bigint,$4::uuid)", [f.ids.listing, pending.photo_id, 0, f.session]),
        "42501", "PHOTO_PENDING_RETIRE_DENIED",
      );
      await client.query("ROLLBACK");
      for (const [sql, args, message] of [
        ['DELETE FROM "ListingPhoto" WHERE id=$1', [pending.photo_id], "permission denied"],
        ['INSERT INTO "PhysicalCleanupQueue"(id,kind,opaque_ref,cutoff,state,next_attempt,fence,attempts) VALUES($1,\'OBJECT\',$2,now(),\'PENDING\',now(),0,0)', [randomUUID(), pending.photo_id], "permission denied"],
        ['INSERT INTO "PhysicalCleanupPendingUploadBarrier"(queue_id,receipt_id,not_before,verification_contract) VALUES($1,$2,now(),\'PENDING_UPLOAD_WRITERS_CLOSED_V1\')', [randomUUID(), randomUUID()], "permission denied"],
        ['INSERT INTO "MutationReceipt"(id,principal_id,command,client_key,payload_hash,resource_kind,resource_id,result_version,outcome) VALUES($1,$2,\'ListingPhotoAbandon.v1\',\'forged\',\'x\',\'Listing\',$3,1,\'ACCEPTED\')', [randomUUID(), randomUUID(), f.ids.listing], "mutation admission denied"],
      ] as const) {
        await client.query("BEGIN");
        await expectDatabaseError(() => client.query(sql, [...args]), "42501", message);
        await client.query("ROLLBACK");
        expect(await snapshot(f)).toEqual(before);
      }
    } finally { client.release(); }

    const metadata = await f.db.c.query(`SELECT p.prosecdef,p.proconfig,r.rolname owner,
      has_function_privilege($1,p.oid,'EXECUTE') runtime_execute,
      has_function_privilege('public',p.oid,'EXECUTE') public_execute
      FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace JOIN pg_roles r ON r.oid=p.proowner
      WHERE n.nspname=$2 AND p.proname IN ('listing_photo_reconcile_v1','listing_photo_pending_retire_v1') ORDER BY p.proname`, [f.role, f.db.schema]);
    expect(metadata.rows).toHaveLength(2);
    expect(metadata.rows.every((row) => row.prosecdef === true && row.runtime_execute === true && row.public_execute === false)).toBe(true);
    expect(metadata.rows.every((row) => row.proconfig?.includes("search_path=pg_catalog"))).toBe(true);

    const legal = await f.service.abandon({ listing_id: f.ids.listing, photo_id: pending.photo_id, expected_version: 0, confirmation: "ABANDON_UNFINISHED_UPLOAD", idempotency_key: randomUUID() });
    expect(legal).toMatchObject({ abandoned_photo_id: pending.photo_id, accepted: { command: "ListingPhotoAbandon.v1" } });
  } finally { await f.close(); }
});

test("fifteen pending uploads have no sixteenth slot; one abandonment releases exactly one slot and replacement uses a fresh identity", async () => {
  const f = await photosFixture();
  try {
    const pending = [];
    for (let i = 0; i < 15; i++) pending.push(await f.service.presign({
      listing_id: f.ids.listing, content_type: "image/jpeg", size_bytes: jpeg(8).byteLength,
      label: `pending-${i}`, idempotency_key: randomUUID(),
    }));
    await expect(f.service.presign({ listing_id: f.ids.listing, content_type: "image/jpeg", size_bytes: jpeg(8).byteLength, idempotency_key: randomUUID() })).rejects.toThrow("PHOTO_COUNT");
    const target = pending[7]!;
    const preserved = await f.db.c.query('SELECT id,position,label,object_key FROM "ListingPhoto" WHERE listing_id=$1 ORDER BY position', [f.ids.listing]);
    const domainBefore = await f.db.c.query('SELECT quantity,status,unit_price_cents::text,condition FROM "Listing" WHERE id=$1', [f.ids.listing]);
    const key = randomUUID();
    const first = await f.service.abandon({ listing_id: f.ids.listing, photo_id: target.photo_id, expected_version: 0, confirmation: "ABANDON_UNFINISHED_UPLOAD", idempotency_key: key });
    const replay = await f.service.abandon({ listing_id: f.ids.listing, photo_id: target.photo_id, expected_version: 0, confirmation: "ABANDON_UNFINISHED_UPLOAD", idempotency_key: key });
    expect(replay).toEqual(first);
    expect(first.current.capacity).toEqual({ limit: 15, occupied: 14, available: 1 });
    const replacement = await f.service.presign({ listing_id: f.ids.listing, content_type: "image/jpeg", size_bytes: jpeg(8).byteLength, label: "replacement", idempotency_key: randomUUID() });
    expect(replacement.photo_id).not.toBe(target.photo_id);
    const after = await f.db.c.query('SELECT id,position,label,object_key FROM "ListingPhoto" WHERE listing_id=$1 ORDER BY position', [f.ids.listing]);
    expect(after.rows.filter((row) => row.id !== replacement.photo_id)).toEqual(preserved.rows.filter((row) => row.id !== target.photo_id));
    expect(await f.db.c.query('SELECT quantity,status,unit_price_cents::text,condition FROM "Listing" WHERE id=$1', [f.ids.listing])).toEqual(domainBefore);
    const effects = await f.db.c.query(`SELECT
      (SELECT count(*)::int FROM "ListingPhoto") photos,
      (SELECT count(*)::int FROM "PhysicalCleanupQueue" WHERE opaque_ref=$1) queues,
      (SELECT count(*)::int FROM "PhysicalCleanupPendingUploadBarrier" b JOIN "PhysicalCleanupQueue" q ON q.id=b.queue_id WHERE q.opaque_ref=$1) barriers,
      (SELECT count(*)::int FROM "MutationReceipt" WHERE command='ListingPhotoAbandon.v1' AND client_key=$2) receipts,
      (SELECT version FROM "Listing" WHERE id=$3) listing_version,
      (SELECT version FROM "StockVersion" WHERE user_id=$4 AND variant_id=$5) stock_version`,
    [target.photo_id, key, f.ids.listing, f.ids.seller, f.ids.variant]);
    expect(effects.rows[0]).toEqual({ photos: 15, queues: 1, barriers: 1, receipts: 1, listing_version: 1, stock_version: 1 });
  } finally { await f.close(); }
}, 60_000);

test("fourteen finalized objects and one pending preserve every frozen identity, order, label and byte while abandonment releases one slot", async () => {
  const f = await photosFixture();
  try {
    for (let i = 0; i < 14; i++) {
      const bytes = jpeg(8 + i);
      const pre = await f.service.presign({
        listing_id: f.ids.listing, content_type: "image/jpeg", size_bytes: bytes.byteLength,
        label: `finalized-${i}`, idempotency_key: randomUUID(),
      });
      expect((await fetch(pre.upload_url, { method: "PUT", headers: { "content-type": "image/jpeg" }, body: Buffer.from(bytes) })).status).toBe(200);
      await f.service.finalize({ listing_id: f.ids.listing, finalize_token: pre.finalize_token, idempotency_key: randomUUID() });
    }
    const pending = await f.service.presign({ listing_id: f.ids.listing, content_type: "image/jpeg", size_bytes: jpeg(8).byteLength, label: "retire-me", idempotency_key: randomUUID() });
    await expect(f.service.presign({ listing_id: f.ids.listing, content_type: "image/jpeg", size_bytes: jpeg(8).byteLength, idempotency_key: randomUUID() })).rejects.toThrow("PHOTO_COUNT");
    const frozen = await f.db.c.query(`SELECT id,position,label,object_key,etag,byte_size::int,finalized_at
      FROM "ListingPhoto" WHERE listing_id=$1 AND finalized_at IS NOT NULL ORDER BY position`, [f.ids.listing]);
    expect(frozen.rows).toHaveLength(14);
    const frozenBytes = new Map(frozen.rows.map((row) => [row.id, Buffer.from(f.store.bytes(row.object_key) ?? [])]));
    const domain = await f.db.c.query('SELECT quantity,status,unit_price_cents::text,condition FROM "Listing" WHERE id=$1', [f.ids.listing]);
    await f.service.abandon({ listing_id: f.ids.listing, photo_id: pending.photo_id, expected_version: 0, confirmation: "ABANDON_UNFINISHED_UPLOAD", idempotency_key: randomUUID() });
    const replacement = await f.service.presign({ listing_id: f.ids.listing, content_type: "image/jpeg", size_bytes: jpeg(8).byteLength, label: "fresh", idempotency_key: randomUUID() });
    expect(replacement.photo_id).not.toBe(pending.photo_id);
    const after = await f.db.c.query(`SELECT id,position,label,object_key,etag,byte_size::int,finalized_at
      FROM "ListingPhoto" WHERE listing_id=$1 AND finalized_at IS NOT NULL ORDER BY position`, [f.ids.listing]);
    expect(after.rows).toEqual(frozen.rows);
    for (const row of after.rows) expect(f.store.bytes(row.object_key)).toEqual(frozenBytes.get(row.id));
    expect(await f.db.c.query('SELECT quantity,status,unit_price_cents::text,condition FROM "Listing" WHERE id=$1', [f.ids.listing])).toEqual(domain);
    expect((await f.service.reconcile({ listing_id: f.ids.listing, photo_ids: [pending.photo_id, replacement.photo_id].sort(), mutation: null, probe_photo_id: null })).capacity)
      .toEqual({ limit: 15, occupied: 15, available: 0 });
  } finally { await f.close(); }
}, 60_000);

test("queue, barrier, photo delete, listing, stock and receipt faults fully roll back and the same key retries once", async () => {
  const stages = [
    { table: "PhysicalCleanupQueue", event: "INSERT" },
    { table: "PhysicalCleanupPendingUploadBarrier", event: "INSERT" },
    { table: "ListingPhoto", event: "DELETE" },
    { table: "Listing", event: "UPDATE" },
    { table: "StockVersion", event: "UPDATE" },
    { table: "MutationReceipt", event: "INSERT" },
  ] as const;
  for (const [index, stage] of stages.entries()) {
    const f = await photosFixture();
    try {
      const pending = await f.service.presign({ listing_id: f.ids.listing, content_type: "image/jpeg", size_bytes: jpeg(8).byteLength, idempotency_key: randomUUID() });
      const before = await fullSnapshot(f);
      const fault = `r20_fault_${index}`;
      await f.db.c.query(`CREATE FUNCTION "${f.db.schema}"."${fault}"() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN RAISE EXCEPTION USING ERRCODE='XX000',MESSAGE='R20_FAULT_${index}'; END$$`);
      await f.db.c.query(`CREATE TRIGGER "${fault}" BEFORE ${stage.event} ON "${stage.table}" FOR EACH ROW EXECUTE FUNCTION "${f.db.schema}"."${fault}"()`);
      const key = `fault-retry-${index}`;
      const request = { listing_id: f.ids.listing, photo_id: pending.photo_id, expected_version: 0, confirmation: "ABANDON_UNFINISHED_UPLOAD" as const, idempotency_key: key };
      await expect(f.service.abandon(request)).rejects.toThrow(`R20_FAULT_${index}`);
      expect(await fullSnapshot(f)).toEqual(before);
      await f.db.c.query(`DROP TRIGGER "${fault}" ON "${stage.table}"`);
      const recovered = await f.service.abandon(request);
      expect(recovered).toMatchObject({ abandoned_photo_id: pending.photo_id, accepted: { command: "ListingPhotoAbandon.v1", result_version: 1 } });
      expect(await snapshot(f)).toMatchObject({ photos: 0, queues: 1, barriers: 1, listing_version: 1, stock_version: 1 });
      expect((await f.db.c.query("SELECT count(*)::int n FROM \"MutationReceipt\" WHERE command='ListingPhotoAbandon.v1' AND client_key=$1", [key])).rows[0].n).toBe(1);
    } finally { await f.close(); }
  }
}, 60_000);

test("reconcile and abandon enforce same-resource authorization, lifecycle denials and typed bounded probe outcomes before effects", async () => {
  const f = await photosFixture();
  try {
    const pending = await f.service.presign({ listing_id: f.ids.listing, content_type: "image/jpeg", size_bytes: jpeg(8).byteLength, idempotency_key: randomUUID() });
    const before = await fullSnapshot(f);
    const reconcile = { listing_id: f.ids.listing, photo_ids: [pending.photo_id], mutation: null, probe_photo_id: null };
    const abandon = { listing_id: f.ids.listing, photo_id: pending.photo_id, expected_version: 0, confirmation: "ABANDON_UNFINISHED_UPLOAD" as const, idempotency_key: randomUUID() };

    await expect(f.buyerService.reconcile(reconcile)).rejects.toThrow("NOT_FOUND");
    await expect(f.buyerService.abandon(abandon)).rejects.toThrow("NOT_FOUND");
    await expect(f.service.abandon({ ...abandon, expected_version: 1, idempotency_key: randomUUID() })).rejects.toThrow("PREVIEW_STALE");
    await expect(f.service.abandon({ ...abandon, photo_id: randomUUID(), idempotency_key: randomUUID() })).rejects.toThrow("NOT_FOUND");
    expect(await fullSnapshot(f)).toEqual(before);

    const setProtected = async (table: string, sql: string, args: unknown[]) => {
      await f.db.c.query(`ALTER TABLE "${table}" DISABLE TRIGGER guard_admit`);
      try { await f.db.c.query(sql, args); } finally { await f.db.c.query(`ALTER TABLE "${table}" ENABLE TRIGGER guard_admit`); }
    };
    await setProtected("User", 'UPDATE "User" SET google_sub=NULL WHERE id=$1', [f.ids.seller]);
    await expect(f.service.abandon({ ...abandon, idempotency_key: randomUUID() })).rejects.toThrow("VERIFICATION_REQUIRED");
    await setProtected("User", 'UPDATE "User" SET google_sub=$2 WHERE id=$1', [f.ids.seller, `verified-${f.ids.seller}`]);

    await setProtected("Session", 'UPDATE "Session" SET revoked_at=clock_timestamp() WHERE id=$1', [f.session]);
    await expect(f.service.reconcile(reconcile)).rejects.toThrow("FORBIDDEN");
    await expect(f.service.abandon({ ...abandon, idempotency_key: randomUUID() })).rejects.toThrow("FORBIDDEN");
    await setProtected("Session", 'UPDATE "Session" SET revoked_at=NULL,expires_at=clock_timestamp()+interval \'1 hour\' WHERE id=$1', [f.session]);

    await setProtected("Session", 'UPDATE "Session" SET expires_at=clock_timestamp()-interval \'1 second\' WHERE id=$1', [f.session]);
    await expect(f.service.reconcile(reconcile)).rejects.toThrow("FORBIDDEN");
    await setProtected("Session", 'UPDATE "Session" SET expires_at=clock_timestamp()+interval \'1 hour\' WHERE id=$1', [f.session]);

    await setProtected("User", 'UPDATE "User" SET disabled_at=clock_timestamp() WHERE id=$1', [f.ids.seller]);
    await expect(f.service.reconcile(reconcile)).rejects.toThrow("FORBIDDEN");
    await setProtected("User", 'UPDATE "User" SET disabled_at=NULL WHERE id=$1', [f.ids.seller]);

    for (const expected of ["PRESENT_UNVERIFIED", "MISSING", "UNKNOWN"] as const) {
      const probe: ObjectProbe = expected === "UNKNOWN" ? async () => { throw new Error("provider unavailable"); } : async () => expected;
      const service = new PhotosService(f.runtime, { user_id: f.ids.seller, session_id: f.session }, f.key, f.s3,
        async () => null, async () => null, async () => {}, probe);
      const result = await service.reconcile({ ...reconcile, probe_photo_id: pending.photo_id });
      expect(result.pending.find((photo) => photo.photo_id === pending.photo_id)?.bytes).toBe(expected);
    }
    const absentProbe = new PhotosService(f.runtime, { user_id: f.ids.seller, session_id: f.session }, f.key, f.s3,
      async () => null, async () => null, async () => {}, async () => "PRESENT_UNVERIFIED");
    const absent = randomUUID();
    const absentResult = await absentProbe.reconcile({ listing_id: f.ids.listing, photo_ids: [absent], mutation: null, probe_photo_id: absent });
    expect(absentResult.selected).toEqual([{ photo_id: absent, state: "ABSENT" }]);
    expect(absentResult.pending.every((photo) => photo.bytes === "UNOBSERVED")).toBe(true);

    await setProtected("Listing", 'UPDATE "Listing" SET status=\'CLOSED\' WHERE id=$1', [f.ids.listing]);
    expect(await f.service.reconcile(reconcile)).toMatchObject({ status: "CLOSED" });
    await expect(f.service.abandon({ ...abandon, idempotency_key: randomUUID() })).rejects.toThrow("NOT_FOUND");
  } finally { await f.close(); }
}, 60_000);

async function waitForBlocked(f: Fixture) {
  for (let attempt = 0; attempt < 150; attempt++) {
    const [row] = (await f.db.c.query<{ n: number }>(`SELECT count(*)::int n FROM pg_stat_activity
      WHERE usename=$1 AND wait_event_type='Lock'`, [f.role])).rows;
    if ((row?.n ?? 0) >= 1) return;
    await pause(10);
  }
  throw new Error("PHOTO_RACE_NOT_BLOCKED");
}

test("finalize and abandon serialize in both observed PostgreSQL lock-winner orders", async () => {
  for (const finalizeFirst of [true, false]) {
    const f = await photosFixture();
    try {
      const bytes = jpeg(8);
      const pre = await f.service.presign({ listing_id: f.ids.listing, content_type: "image/jpeg", size_bytes: bytes.byteLength, label: "race", idempotency_key: randomUUID() });
      expect((await fetch(pre.upload_url, { method: "PUT", headers: { "content-type": "image/jpeg" }, body: Buffer.from(bytes) })).status).toBe(200);
      const blocker = await f.pool.connect();
      await blocker.query("BEGIN");
      await blocker.query('SELECT id FROM "Listing" WHERE id=$1 FOR UPDATE', [f.ids.listing]);
      const finalize = () => f.service.finalize({ listing_id: f.ids.listing, finalize_token: pre.finalize_token, idempotency_key: randomUUID() });
      const abandon = () => f.service.abandon({ listing_id: f.ids.listing, photo_id: pre.photo_id, expected_version: 0, confirmation: "ABANDON_UNFINISHED_UPLOAD", idempotency_key: randomUUID() });
      const first = finalizeFirst ? finalize() : abandon();
      await waitForBlocked(f);
      const second = finalizeFirst ? abandon() : finalize();
      await pause(20);
      await blocker.query("COMMIT");
      blocker.release();
      const outcomes = await Promise.allSettled([first, second]);
      expect(outcomes[0].status).toBe("fulfilled");
      expect(outcomes[1].status).toBe("rejected");
      const truth = await f.db.c.query(`SELECT
        (SELECT count(*)::int FROM "ListingPhoto" WHERE id=$1) photos,
        (SELECT count(*)::int FROM "ListingPhoto" WHERE id=$1 AND finalized_at IS NOT NULL) finalized,
        (SELECT count(*)::int FROM "PhysicalCleanupQueue" WHERE opaque_ref=$1::text) queues,
        (SELECT count(*)::int FROM "MutationReceipt" WHERE command='ListingPhotoAbandon.v1') abandon_receipts`, [pre.photo_id]);
      expect(truth.rows[0]).toEqual(finalizeFirst
        ? { photos: 1, finalized: 1, queues: 0, abandon_receipts: 0 }
        : { photos: 0, finalized: 0, queues: 1, abandon_receipts: 1 });
      if (finalizeFirst) {
        const row = await f.db.c.query('SELECT byte_size::int,etag,object_key FROM "ListingPhoto" WHERE id=$1', [pre.photo_id]);
        expect(row.rows[0]).toMatchObject({ byte_size: bytes.byteLength });
        expect(f.store.bytes(row.rows[0].object_key)).toEqual(Buffer.from(bytes));
      }
    } finally { await f.close(); }
  }
}, 60_000);
