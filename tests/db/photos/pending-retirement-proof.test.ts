import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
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

async function enterPendingContext(
  f: Fixture,
  client: PoolClient,
  key: string = randomUUID(),
  command = "ListingPhotoAbandon.v1",
) {
  const receipt = randomUUID();
  await client.query("BEGIN");
  const principal = (await client.query<{ principal: string }>(
    "SELECT enter_auth_v1($1,$2::uuid,$3::uuid,$2::uuid,$4::uuid,$5,$6,$7::uuid) principal",
    [command, f.ids.seller, f.session, f.ids.variant, key, "a".repeat(64), receipt],
  )).rows[0]!.principal;
  await client.query("SELECT prepare_write_v1()");
  return { receipt, principal };
}

async function completeDirectAbandon(
  f: Fixture,
  client: PoolClient,
  pending: { photo_id: string },
  key: string,
  seal = true,
) {
  const { receipt, principal } = await enterPendingContext(f, client, key);
  await client.query(
    "SELECT listing_photo_pending_retire_v1($1::uuid,$2::uuid,$3::bigint,$4::uuid)",
    [f.ids.listing, pending.photo_id, 0, f.session],
  );
  const listing = (await client.query<{ version: string; variant_id: string }>(
    `UPDATE "Listing" SET version=version+1 WHERE id=$1 AND seller_id=$2
     AND version=0 AND status='ACTIVE' RETURNING version::text,variant_id`,
    [f.ids.listing, f.ids.seller],
  )).rows[0]!;
  await client.query('UPDATE "StockVersion" SET version=version+1 WHERE user_id=$1 AND variant_id=$2', [f.ids.seller, listing.variant_id]);
  await client.query(`INSERT INTO "MutationReceipt"(id,principal_id,command,client_key,payload_hash,resource_kind,resource_id,result_version,outcome)
    VALUES($1,$2,'ListingPhotoAbandon.v1',$3,$4,'Listing',$5,$6,'ACCEPTED')`,
  [receipt, principal, key, "a".repeat(64), f.ids.listing, listing.version]);
  if (seal) await client.query("SELECT seal_write_v1($1::uuid)", [receipt]);
  return receipt;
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

test("pending retire directly proves constructible context boundaries and private-state refusal provenance", async () => {
  const f = await photosFixture();
  try {
    const pending = await f.service.presign({ listing_id: f.ids.listing, content_type: "image/jpeg", size_bytes: jpeg(8).byteLength, idempotency_key: randomUUID() });
    const before = await fullSnapshot(f);
    await f.db.c.query(`INSERT INTO "${f.db.schema}_guard".command VALUES($1,'R21Adjustment.v1','ADJUSTMENT',1)`, [f.role]);

    for (const command of ["ListingPhotoPresign.v1", "R21Adjustment.v1"]) {
      const client = await f.pool.connect();
      try {
        await enterPendingContext(f, client, randomUUID(), command);
        await expectDatabaseError(
          () => client.query("SELECT listing_photo_pending_retire_v1($1::uuid,$2::uuid,$3::bigint,$4::uuid)", [f.ids.listing, pending.photo_id, 0, f.session]),
          "42501", "PHOTO_PENDING_RETIRE_DENIED",
        );
      } finally {
        await client.query("ROLLBACK").catch(() => {});
        client.release();
      }
      expect(await fullSnapshot(f)).toEqual(before);
    }

    const beforePrepare = await f.pool.connect();
    try {
      await beforePrepare.query("BEGIN");
      await beforePrepare.query(
        "SELECT enter_auth_v1('ListingPhotoAbandon.v1',$1::uuid,$2::uuid,$1::uuid,$3::uuid,$4,$5,$6::uuid)",
        [f.ids.seller, f.session, f.ids.variant, randomUUID(), "a".repeat(64), randomUUID()],
      );
      await expectDatabaseError(
        () => beforePrepare.query("SELECT listing_photo_pending_retire_v1($1::uuid,$2::uuid,0,$3::uuid)", [f.ids.listing, pending.photo_id, f.session]),
        "42501", "PHOTO_PENDING_RETIRE_DENIED",
      );
    } finally {
      await beforePrepare.query("ROLLBACK").catch(() => {});
      beforePrepare.release();
    }

    for (const args of [
      [null, pending.photo_id, 0, f.session],
      [f.ids.listing, null, 0, f.session],
      [f.ids.listing, pending.photo_id, null, f.session],
      [f.ids.listing, pending.photo_id, 0, null],
      [randomUUID(), pending.photo_id, 0, f.session],
      [f.ids.listing, randomUUID(), 0, f.session],
      [f.ids.listing, pending.photo_id, 1, f.session],
      [f.ids.listing, pending.photo_id, 0, randomUUID()],
    ] as const) {
      const client = await f.pool.connect();
      try {
        await enterPendingContext(f, client);
        await expectDatabaseError(
          () => client.query("SELECT listing_photo_pending_retire_v1($1::uuid,$2::uuid,$3::bigint,$4::uuid)", [...args]),
          "42501", "PHOTO_PENDING_RETIRE_DENIED",
        );
      } finally {
        await client.query("ROLLBACK").catch(() => {});
        client.release();
      }
      expect(await fullSnapshot(f)).toEqual(before);
    }

    const privateState = await f.pool.connect();
    try {
      for (const sql of [
        `UPDATE "${f.db.schema}_guard".context SET actor=pg_catalog.gen_random_uuid()`,
        `DELETE FROM "${f.db.schema}_guard".member_row`,
        `UPDATE "${f.db.schema}_guard".command SET revision=2 WHERE login=current_user`,
      ]) {
        await privateState.query("BEGIN");
        await expectDatabaseError(() => privateState.query(sql), "42501", "permission denied");
        await privateState.query("ROLLBACK");
      }
      await expectDatabaseError(
        () => privateState.query(
          "SELECT enter_auth_v1('ListingPhotoAbandon.v1',$1::uuid,$2::uuid,$3::uuid,$4::uuid,$5,$6,$7::uuid)",
          [f.ids.seller, f.session, f.ids.buyer, f.ids.variant, randomUUID(), "a".repeat(64), randomUUID()],
        ),
        "42501", "mutation command denied",
      );
      await expectDatabaseError(
        () => privateState.query(
          "SELECT enter_auth_v1('ListingPhotoAbandon.v1',$1::uuid,$2::uuid,$1::uuid,$3::uuid,$4,$5,$6::uuid)",
          [f.ids.seller, randomUUID(), f.ids.variant, randomUUID(), "a".repeat(64), randomUUID()],
        ),
        "42501", "FORBIDDEN",
      );
    } finally { privateState.release(); }

    await expectDatabaseError(
      () => f.db.c.query(`UPDATE "${f.db.schema}_guard".command SET revision=2 WHERE login=$1 AND command='ListingPhotoAbandon.v1'`, [f.role]),
      "23514", "command_revision_check",
    );
    await f.db.c.query(`DELETE FROM "${f.db.schema}_guard".command WHERE login=$1 AND command='ListingPhotoAbandon.v1'`, [f.role]);
    const missingRegistration = await f.pool.connect();
    try {
      await expectDatabaseError(
        () => missingRegistration.query(
          "SELECT enter_auth_v1('ListingPhotoAbandon.v1',$1::uuid,$2::uuid,$1::uuid,$3::uuid,$4,$5,$6::uuid)",
          [f.ids.seller, f.session, f.ids.variant, randomUUID(), "a".repeat(64), randomUUID()],
        ),
        "42501", "mutation command denied",
      );
    } finally { missingRegistration.release(); }
    await f.db.c.query(`INSERT INTO "${f.db.schema}_guard".command VALUES($1,'ListingPhotoAbandon.v1','LISTING',1)`, [f.role]);
    expect(await fullSnapshot(f)).toEqual(before);
  } finally { await f.close(); }
});

test("restricted runtime rejects forged tickets, skipped and incomplete seals, and post-seal failure retries once", async () => {
  const f = await photosFixture();
  try {
    const client = await f.pool.connect();
    try {
      for (const sql of [
        "SELECT deletion_ticket_v1('ListingPhoto','DELETE','{}'::jsonb,NULL)",
        "SELECT deletion_write_v1('ListingPhoto','{}'::jsonb,NULL)",
        `SELECT seal_domain_v1('${randomUUID()}'::uuid)`,
      ]) {
        const before = await fullSnapshot(f);
        await client.query("BEGIN");
        await expectDatabaseError(() => client.query(sql), "42501", "permission denied");
        await client.query("ROLLBACK");
        expect(await fullSnapshot(f)).toEqual(before);
      }

      const noOp = await enterPendingContext(f, client, "no-op-seal");
      await expectDatabaseError(() => client.query("SELECT seal_write_v1($1::uuid)", [noOp.receipt]), "42501", "fresh receipt required");
      await client.query("ROLLBACK");

      const pendingSkipped = await f.service.presign({ listing_id: f.ids.listing, content_type: "image/jpeg", size_bytes: jpeg(8).byteLength, idempotency_key: randomUUID() });
      const beforeSkipped = await fullSnapshot(f);
      await completeDirectAbandon(f, client, pendingSkipped, "skipped-seal", false);
      await expectDatabaseError(() => client.query("COMMIT"), "42501", "unsealed mutation");
      expect(await fullSnapshot(f)).toEqual(beforeSkipped);

      const pendingFailure = await f.service.presign({ listing_id: f.ids.listing, content_type: "image/jpeg", size_bytes: jpeg(8).byteLength, idempotency_key: randomUUID() });
      const beforeFailure = await fullSnapshot(f);
      const key = randomUUID();
      await completeDirectAbandon(f, client, pendingFailure, key);
      await expectDatabaseError(() => client.query("SELECT 1/0"), "22012", "division by zero");
      await client.query("ROLLBACK");
      expect(await fullSnapshot(f)).toEqual(beforeFailure);
      const recovered = await f.service.abandon({ listing_id: f.ids.listing, photo_id: pendingFailure.photo_id, expected_version: 0, confirmation: "ABANDON_UNFINISHED_UPLOAD", idempotency_key: key });
      expect(recovered).toMatchObject({ abandoned_photo_id: pendingFailure.photo_id, accepted: { command: "ListingPhotoAbandon.v1", result_version: 1 } });
      expect((await f.db.c.query("SELECT count(*)::int n FROM \"MutationReceipt\" WHERE command='ListingPhotoAbandon.v1' AND client_key=$1", [key])).rows[0].n).toBe(1);

      const pendingControl = await f.service.presign({ listing_id: f.ids.listing, content_type: "image/jpeg", size_bytes: jpeg(8).byteLength, idempotency_key: randomUUID() });
      const beforeControl = await fullSnapshot(f);
      await enterPendingContext(f, client, "legal-direct-control");
      const retired = await client.query("SELECT listing_photo_pending_retire_v1($1::uuid,$2::uuid,$3::bigint,$4::uuid) id", [f.ids.listing, pendingControl.photo_id, 1, f.session]);
      expect(retired.rows).toEqual([{ id: pendingControl.photo_id }]);
      await client.query("ROLLBACK");
      expect(await fullSnapshot(f)).toEqual(beforeControl);
    } finally { client.release(); }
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
  } finally { await f.close(); }
}, 60_000);

test("synthetic pre-runtime lifecycle states are refused without runtime trigger bypasses or effects", async () => {
  const cases = [
    {
      name: "unverified",
      seed: async (f: Fixture["db"]["c"], ids: Fixture["ids"]) => { await f.query('UPDATE "User" SET google_sub=NULL WHERE id=$1', [ids.seller]); },
      assert: async (f: Fixture) => expect(f.service.abandon({ listing_id: f.ids.listing, photo_id: randomUUID(), expected_version: 0, confirmation: "ABANDON_UNFINISHED_UPLOAD", idempotency_key: randomUUID() })).rejects.toThrow("VERIFICATION_REQUIRED"),
    },
    {
      name: "revoked session",
      seed: async (f: Fixture["db"]["c"], ids: Fixture["ids"]) => { await f.query('UPDATE "Session" SET revoked_at=clock_timestamp() WHERE user_id=$1', [ids.seller]); },
      assert: async (f: Fixture) => expect(f.service.reconcile({ listing_id: f.ids.listing, photo_ids: [], mutation: null, probe_photo_id: null })).rejects.toThrow("FORBIDDEN"),
    },
    {
      name: "expired session",
      seed: async (f: Fixture["db"]["c"], ids: Fixture["ids"]) => { await f.query('UPDATE "Session" SET expires_at=clock_timestamp()-interval \'1 second\' WHERE user_id=$1', [ids.seller]); },
      assert: async (f: Fixture) => expect(f.service.reconcile({ listing_id: f.ids.listing, photo_ids: [], mutation: null, probe_photo_id: null })).rejects.toThrow("FORBIDDEN"),
    },
    {
      name: "disabled seller",
      seed: async (f: Fixture["db"]["c"], ids: Fixture["ids"]) => { await f.query('UPDATE "User" SET disabled_at=clock_timestamp() WHERE id=$1', [ids.seller]); },
      assert: async (f: Fixture) => expect(f.service.reconcile({ listing_id: f.ids.listing, photo_ids: [], mutation: null, probe_photo_id: null })).rejects.toThrow("FORBIDDEN"),
    },
    {
      name: "closed listing",
      seed: async (f: Fixture["db"]["c"], ids: Fixture["ids"]) => { await f.query('UPDATE "Listing" SET status=\'CLOSED\' WHERE id=$1', [ids.listing]); },
      assert: async (f: Fixture) => {
        await expect(f.service.reconcile({ listing_id: f.ids.listing, photo_ids: [], mutation: null, probe_photo_id: null })).resolves.toMatchObject({ status: "CLOSED" });
        await expect(f.service.abandon({ listing_id: f.ids.listing, photo_id: randomUUID(), expected_version: 0, confirmation: "ABANDON_UNFINISHED_UPLOAD", idempotency_key: randomUUID() })).rejects.toThrow("NOT_FOUND");
      },
    },
  ] as const;
  for (const lifecycleCase of cases) {
    const f = await photosFixture({ seed: lifecycleCase.seed });
    try {
      const before = await fullSnapshot(f);
      await lifecycleCase.assert(f);
      expect(await fullSnapshot(f), lifecycleCase.name).toEqual(before);
    } finally { await f.close(); }
  }
}, 60_000);

async function waitForBlocked(f: Fixture, blockerPid: number, expected: number) {
  for (let attempt = 0; attempt < 150; attempt++) {
    const rows = (await f.db.c.query<{ pid: number; blockers: number[] }>(`SELECT pid,pg_catalog.pg_blocking_pids(pid) blockers
      FROM pg_stat_activity WHERE usename=$1 AND wait_event_type='Lock' ORDER BY pid`, [f.role])).rows;
    if (new Set(rows.map((row) => row.pid)).size >= expected && rows.every((row) => row.blockers.length > 0)) {
      expect(rows.some((row) => row.blockers.includes(blockerPid))).toBe(true);
      return rows;
    }
    await pause(10);
  }
  throw new Error(`PHOTO_RACE_EXPECTED_${expected}_BLOCKED_BACKENDS`);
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
      const blockerPid = (await blocker.query<{ pid: number }>("SELECT pg_backend_pid() pid")).rows[0]!.pid;
      await blocker.query('SELECT id FROM "Listing" WHERE id=$1 FOR UPDATE', [f.ids.listing]);
      const finalize = () => f.service.finalize({ listing_id: f.ids.listing, finalize_token: pre.finalize_token, idempotency_key: randomUUID() });
      const abandon = () => f.service.abandon({ listing_id: f.ids.listing, photo_id: pre.photo_id, expected_version: 0, confirmation: "ABANDON_UNFINISHED_UPLOAD", idempotency_key: randomUUID() });
      const first = finalizeFirst ? finalize() : abandon();
      await waitForBlocked(f, blockerPid, 1);
      const second = finalizeFirst ? abandon() : finalize();
      try {
        const graph = await waitForBlocked(f, blockerPid, 2);
        expect(new Set(graph.map((row) => row.pid)).size).toBe(2);
      } finally {
        await blocker.query("ROLLBACK").catch(() => {});
        blocker.release();
      }
      const outcomes = await Promise.allSettled([first, second]);
      expect(outcomes[0].status).toBe("fulfilled");
      expect(outcomes[1].status).toBe("rejected");
      const truth = await f.db.c.query(`SELECT
        (SELECT count(*)::int FROM "ListingPhoto" WHERE id=$1) photos,
        (SELECT count(*)::int FROM "ListingPhoto" WHERE id=$1 AND finalized_at IS NOT NULL) finalized,
        (SELECT count(*)::int FROM "PhysicalCleanupQueue" WHERE opaque_ref=$1::text) queues,
        (SELECT count(*)::int FROM "PhysicalCleanupPendingUploadBarrier" b JOIN "PhysicalCleanupQueue" q ON q.id=b.queue_id WHERE q.opaque_ref=$1::text) barriers,
        (SELECT count(*)::int FROM "MutationReceipt" WHERE command='ListingPhotoAbandon.v1') abandon_receipts`, [pre.photo_id]);
      expect(truth.rows[0]).toEqual(finalizeFirst
        ? { photos: 1, finalized: 1, queues: 0, barriers: 0, abandon_receipts: 0 }
        : { photos: 0, finalized: 0, queues: 1, barriers: 1, abandon_receipts: 1 });
      if (finalizeFirst) {
        const row = await f.db.c.query('SELECT byte_size::int,etag,object_key FROM "ListingPhoto" WHERE id=$1', [pre.photo_id]);
        expect(row.rows[0]).toMatchObject({ byte_size: bytes.byteLength });
        expect(f.store.bytes(row.rows[0].object_key)).toEqual(Buffer.from(bytes));
      }
    } finally { await f.close(); }
  }
}, 60_000);
