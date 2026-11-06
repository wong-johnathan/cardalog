import { randomUUID } from "node:crypto";
import { expect, test, vi } from "vitest";
import { ListingsService } from "../../../src/server/listings/service";
import { jpeg, photosFixture } from "./fixture";

vi.mock("server-only", () => ({}));

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForBlocked(f: Awaited<ReturnType<typeof photosFixture>>, count: number) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const [row] = (await f.db.c.query<{ n: number }>(`SELECT count(DISTINCT l.pid)::int n
      FROM pg_locks l JOIN pg_stat_activity a ON a.pid=l.pid
      WHERE a.datname=current_database() AND l.pid<>pg_backend_pid() AND NOT l.granted`)).rows;
    if ((row?.n ?? 0) >= count) return;
    await pause(10);
  }
  throw new Error(`BLOCKED_SESSION_BARRIER_TIMEOUT:${count}`);
}

async function tableBarrier(f: Awaited<ReturnType<typeof photosFixture>>, first: () => Promise<unknown>, second: () => Promise<unknown>) {
  await f.db.c.query("BEGIN");
  // A row lock lets both commands finish their non-locking discovery, then
  // observes the first guarded transaction waiting at the shared Listing lock.
  // Releasing it preserves PostgreSQL's waiter order across the mutation seam
  // instead of merely ordering an early catalogue SELECT.
  await f.db.c.query('SELECT id FROM "Listing" WHERE id=$1 FOR UPDATE', [f.ids.listing]);
  const a = first();
  await waitForBlocked(f, 1);
  const b = second();
  // The first operation is observably queued on the database lock. Starting
  // the second only after that observation gives PostgreSQL a deterministic
  // lock-queue order; it may still be waiting for a Prisma pool checkout and
  // therefore is not required to appear as a second pg_stat_activity waiter.
  await pause(20);
  await f.db.c.query("COMMIT");
  return Promise.allSettled([a, b]);
}

async function pendingUpload(f: Awaited<ReturnType<typeof photosFixture>>) {
  const bytes = jpeg(8);
  const pre = await f.service.presign({ listing_id: f.ids.listing, content_type: "image/jpeg", size_bytes: bytes.byteLength, label: "race", idempotency_key: randomUUID() });
  expect((await fetch(pre.upload_url, { method: "PUT", headers: { "content-type": "image/jpeg" }, body: Buffer.from(bytes) })).status).toBe(200);
  return pre;
}

test("independently synchronized save/finalize races preserve both serial winner dispositions", async () => {
  for (const finalizeFirst of [true, false]) {
    const f = await photosFixture();
    try {
      const pre = await pendingUpload(f);
      const finalize = () => f.service.finalize({ listing_id: f.ids.listing, finalize_token: pre.finalize_token, idempotency_key: randomUUID() });
      const save = () => f.service.save(f.ids.listing, { expected_version: 0, photos: [{ photo_id: pre.photo_id, label: "saved" }], idempotency_key: randomUUID() });
      const outcomes = await tableBarrier(f, finalizeFirst ? finalize : save, finalizeFirst ? save : finalize);
      expect(outcomes.some((outcome) => outcome.status === "fulfilled")).toBe(true);
      expect((await f.db.c.query('SELECT finalized_at IS NOT NULL finalized FROM "ListingPhoto" WHERE id=$1', [pre.photo_id])).rows)
        .toEqual([{ finalized: true }]);
      const finalizeOutcome = outcomes[finalizeFirst ? 0 : 1]!;
      const saveOutcome = outcomes[finalizeFirst ? 1 : 0]!;
      expect(finalizeOutcome).toMatchObject({ status: "fulfilled" });
      expect(saveOutcome.status).toBe(finalizeFirst ? "fulfilled" : "rejected");
      if (saveOutcome.status === "rejected") expect(String(saveOutcome.reason)).toContain("PHOTO_PENDING");
      expect((await f.db.c.query('SELECT version FROM "Listing" WHERE id=$1', [f.ids.listing])).rows)
        .toEqual([{ version: finalizeFirst ? 1 : 0 }]);
      expect((await f.db.c.query('SELECT count(*)::int n FROM "PhysicalCleanupQueue"')).rows[0].n).toBe(0);
      if (!finalizeFirst) await expect(save()).resolves.toMatchObject({ version: 1, photos: [{ photo_id: pre.photo_id, position: 0 }] });
    } finally { await f.close(); }
  }
}, 30000);

test("independently synchronized save/presign races never silently delete a pending upload", async () => {
  for (const presignFirst of [true, false]) {
    const removed = randomUUID();
    const f = await photosFixture({ seed: async (c, ids) => {
      await c.query(`INSERT INTO "ListingPhoto"(id,listing_id,object_key,position,label,etag,byte_size,finalized_at)
        VALUES($1,$2,$3,0,'old','fixture-etag',4,'2026-01-01')`, [removed, ids.listing, `fixture-final-${removed}`]);
    } });
    try {
      const presign = () => f.service.presign({ listing_id: f.ids.listing, content_type: "image/jpeg", size_bytes: jpeg(8).byteLength, label: "pending", idempotency_key: randomUUID() });
      const save = () => f.service.save(f.ids.listing, { expected_version: 0, photos: [], idempotency_key: randomUUID() });
      const outcomes = await tableBarrier(f, presignFirst ? presign : save, presignFirst ? save : presign);
      const presignOutcome = outcomes[presignFirst ? 0 : 1]!;
      const saveOutcome = outcomes[presignFirst ? 1 : 0]!;
      expect(presignOutcome).toMatchObject({ status: "fulfilled" });
      expect(saveOutcome.status).toBe(presignFirst ? "rejected" : "fulfilled");
      if (saveOutcome.status === "rejected") {
        expect(String(saveOutcome.reason)).toContain("PHOTO_PENDING");
        expect((await f.db.c.query('SELECT count(*)::int n FROM "PhysicalCleanupQueue"')).rows[0].n).toBe(0);
        expect((await f.db.c.query('SELECT count(*)::int n FROM "ListingPhoto" WHERE finalized_at IS NULL')).rows[0].n).toBe(1);
      } else {
        expect((await f.db.c.query('SELECT opaque_ref FROM "PhysicalCleanupQueue"')).rows).toEqual([{ opaque_ref: removed }]);
        expect((await f.db.c.query('SELECT count(*)::int n FROM "ListingPhoto" WHERE finalized_at IS NULL')).rows[0].n).toBe(1);
      }
    } finally { await f.close(); }
  }
}, 30000);

test("independently synchronized save/close races force both serial dispositions without unqueued removal", async () => {
  for (const closeFirst of [true, false]) {
    const removed = randomUUID();
    const f = await photosFixture({ seed: async (c, ids) => {
      await c.query(`INSERT INTO "ListingPhoto"(id,listing_id,object_key,position,label,etag,byte_size,finalized_at)
        VALUES($1,$2,$3,0,'close-race','fixture-etag',4,'2026-01-01')`, [removed, ids.listing, `fixture-final-${removed}`]);
    } });
    try {
      const close = () => new ListingsService(f.runtime, { user_id: f.ids.seller, session_id: f.session }, f.key)
        .close({ listing_id: f.ids.listing, expected_version: 0, idempotency_key: randomUUID() });
      const save = () => f.service.save(f.ids.listing, { expected_version: 0, photos: [], idempotency_key: randomUUID() });
      const outcomes = await tableBarrier(f, closeFirst ? close : save, closeFirst ? save : close);
      const closeOutcome = outcomes[closeFirst ? 0 : 1]!;
      const saveOutcome = outcomes[closeFirst ? 1 : 0]!;
      expect(closeOutcome.status).toBe(closeFirst ? "fulfilled" : "rejected");
      expect(saveOutcome.status).toBe(closeFirst ? "rejected" : "fulfilled");
      expect((await f.db.c.query('SELECT status,version FROM "Listing" WHERE id=$1', [f.ids.listing])).rows)
        .toEqual([{ status: closeFirst ? "CLOSED" : "ACTIVE", version: 1 }]);
      expect((await f.db.c.query('SELECT count(*)::int n FROM "ListingPhoto" WHERE id=$1', [removed])).rows[0].n)
        .toBe(closeFirst ? 1 : 0);
      expect((await f.db.c.query('SELECT opaque_ref FROM "PhysicalCleanupQueue"')).rows)
        .toEqual(closeFirst ? [] : [{ opaque_ref: removed }]);
    } finally { await f.close(); }
  }
}, 30000);
