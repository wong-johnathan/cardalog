import { randomUUID } from "node:crypto";
import { expect, test, vi } from "vitest";
import { PhotosService, type ObjectProbe } from "../../../src/server/photos/service";
import { jpeg, photosFixture } from "./fixture";

vi.mock("server-only", () => ({}));

type Fixture = Awaited<ReturnType<typeof photosFixture>>;
const request = (f: Fixture, photoId: string, probe = true) => ({
  listing_id: f.ids.listing, photo_ids: [photoId], mutation: null,
  probe_photo_id: probe ? photoId : null,
});
const service = (f: Fixture, probe: ObjectProbe, actor: { user_id: string; session_id: string } = { user_id: f.ids.seller, session_id: f.session }) =>
  new PhotosService(f.runtime, actor, f.key, f.s3, f.ports.fetchObject, f.ports.promoteObject, f.ports.deleteObject, probe);
async function pending(f: Fixture, upload = true) {
  const pre = await f.service.presign({
    listing_id: f.ids.listing, content_type: "image/jpeg", size_bytes: jpeg(16).byteLength,
    idempotency_key: randomUUID(),
  });
  const staging = decodeURIComponent(new URL(pre.upload_url).pathname.slice(`/${f.s3.bucket}/`.length));
  const final = (await f.db.c.query<{ object_key: string }>('SELECT object_key FROM "ListingPhoto" WHERE id=$1', [pre.photo_id])).rows[0]!.object_key;
  if (upload) expect((await fetch(pre.upload_url, { method: "PUT", headers: { "content-type": "image/jpeg" }, body: Buffer.from(jpeg(16)) })).status).toBe(200);
  return { pre, staging, final };
}
const receiptCount = async (f: Fixture) => (await f.db.c.query('SELECT count(*)::int n FROM "MutationReceipt"')).rows[0].n;

// Actual disposable PG + existing synthetic HTTP SigV4 store, NOT stock S3 proof.
test("pending reconcile observes staging-only PUT, not persisted final key, without a receipt or capability leak", async () => {
  const f = await photosFixture();
  try {
    const { pre, staging, final } = await pending(f);
    expect(staging).toBe(`${f.ids.seller}/${f.ids.listing}/staging/${pre.photo_id}`);
    expect(final).toBe(`${f.ids.seller}/${f.ids.listing}/final/${pre.photo_id}`);
    expect(f.store.keys()).toEqual([staging]);
    const probe = vi.fn<ObjectProbe>(async (key) => f.store.bytes(key) ? "PRESENT_UNVERIFIED" : "MISSING");
    const receipts = await receiptCount(f);
    const result = await service(f, probe).reconcile(request(f, pre.photo_id));
    expect(result.pending[0]?.bytes).toBe("PRESENT_UNVERIFIED");
    expect(probe.mock.calls).toEqual([[staging]]);
    expect(result.photos).toEqual([]);
    expect(result.selected).toEqual([{ photo_id: pre.photo_id, state: "PENDING" }]);
    expect(await receiptCount(f)).toBe(receipts);
    const persisted = (await f.db.c.query('SELECT object_key,finalized_at,upload_token_consumed_at FROM "ListingPhoto" WHERE id=$1', [pre.photo_id])).rows[0];
    expect(persisted).toEqual({ object_key: final, finalized_at: null, upload_token_consumed_at: null });
    for (const secret of [staging, final, pre.finalize_token, "object_key", "upload_token_hash"]) expect(JSON.stringify(result)).not.toContain(secret);
  } finally { await f.close(); }
});

test("a final-only object cannot make missing staging appear present; no-probe remains UNOBSERVED", async () => {
  const f = await photosFixture();
  try {
    const { pre, staging, final } = await pending(f, false);
    f.store.seedObject(final, Buffer.from(jpeg(16)));
    const probe = vi.fn<ObjectProbe>(async (key) => f.store.bytes(key) ? "PRESENT_UNVERIFIED" : "MISSING");
    const s = service(f, probe);
    expect((await s.reconcile(request(f, pre.photo_id, false))).pending[0]?.bytes).toBe("UNOBSERVED");
    expect(probe).not.toHaveBeenCalled();
    expect((await s.reconcile(request(f, pre.photo_id))).pending[0]?.bytes).toBe("MISSING");
    expect(probe.mock.calls).toEqual([[staging]]);
  } finally { await f.close(); }
});

test.each(["unknown", "transport"])("%s probe result remains UNKNOWN, not byte verification", async (mode) => {
  const f = await photosFixture();
  try {
    const { pre, staging } = await pending(f);
    const probe = vi.fn<ObjectProbe>(async () => { if (mode === "transport") throw new Error("synthetic transport failure"); return "UNKNOWN"; });
    const result = await service(f, probe).reconcile(request(f, pre.photo_id));
    expect(result.pending[0]).toMatchObject({ state: "ACTIVE", bytes: "UNKNOWN" });
    expect(result.photos).toEqual([]);
    expect(probe.mock.calls).toEqual([[staging]]);
  } finally { await f.close(); }
});

test.each(["foreign-owner", "foreign-listing", "missing-photo", "revoked-session", "disabled-user", "finalized", "abandoned"])("%s never probes storage", async (mode) => {
  const f = await photosFixture();
  try {
    const { pre } = await pending(f);
    const probe = vi.fn<ObjectProbe>(async (key) => f.store.bytes(key) ? "PRESENT_UNVERIFIED" : "MISSING");
    let actor: { user_id: string; session_id: string } = { user_id: f.ids.seller, session_id: f.session };
    const input = request(f, pre.photo_id);
    if (mode === "foreign-owner") {
      const session = (await f.db.c.query<{ id: string }>('SELECT id FROM "Session" WHERE user_id=$1', [f.ids.buyer])).rows[0]!.id;
      actor = { user_id: f.ids.buyer, session_id: session };
    }
    if (mode === "foreign-listing") input.listing_id = randomUUID();
    if (mode === "missing-photo") input.photo_ids = [input.probe_photo_id = randomUUID()];
    if (mode === "revoked-session") {
      await f.db.c.query('ALTER TABLE "Session" DISABLE TRIGGER guard_admit');
      await f.db.c.query('UPDATE "Session" SET revoked_at=clock_timestamp() WHERE id=$1', [f.session]);
      await f.db.c.query('ALTER TABLE "Session" ENABLE TRIGGER guard_admit');
    }
    if (mode === "disabled-user") {
      await f.db.c.query('ALTER TABLE "User" DISABLE TRIGGER guard_admit');
      await f.db.c.query('UPDATE "User" SET disabled_at=clock_timestamp() WHERE id=$1', [f.ids.seller]);
      await f.db.c.query('ALTER TABLE "User" ENABLE TRIGGER guard_admit');
    }
    if (mode === "finalized") await f.service.finalize({ listing_id: f.ids.listing, finalize_token: pre.finalize_token, idempotency_key: randomUUID() });
    if (mode === "abandoned") await f.service.abandon({ listing_id: f.ids.listing, photo_id: pre.photo_id, expected_version: 0, confirmation: "ABANDON_UNFINISHED_UPLOAD", idempotency_key: randomUUID() });
    const run = service(f, probe, actor).reconcile(input);
    if (["foreign-owner", "foreign-listing", "revoked-session", "disabled-user"].includes(mode)) await expect(run).rejects.toThrow();
    else {
      const result = await run;
      if (mode === "missing-photo") expect(result.pending).toEqual([expect.objectContaining({ photo_id: pre.photo_id, bytes: "UNOBSERVED" })]);
      else expect(result.pending).toEqual([]);
      expect(result.selected[0]?.state).toBe(mode === "finalized" ? "FINALIZED" : "ABSENT");
    }
    expect(probe).not.toHaveBeenCalled();
  } finally { await f.close(); }
});

test.each(["finalize", "abandon", "revoke-session"])("fresh read after delayed probe racing %s cannot revive stale pending state", async (mode) => {
  const f = await photosFixture();
  let release!: () => void;
  let admitted!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const entered = new Promise<void>((resolve) => { admitted = resolve; });
  let inFlight: ReturnType<PhotosService["reconcile"]> | undefined;
  try {
    const { pre, staging } = await pending(f);
    const probe = vi.fn<ObjectProbe>(async (key) => {
      const observed = f.store.bytes(key) ? "PRESENT_UNVERIFIED" : "MISSING";
      admitted(); await held; return observed;
    });
    inFlight = service(f, probe).reconcile(request(f, pre.photo_id));
    await entered;
    if (mode === "finalize") await f.service.finalize({ listing_id: f.ids.listing, finalize_token: pre.finalize_token, idempotency_key: randomUUID() });
    if (mode === "abandon") await f.service.abandon({ listing_id: f.ids.listing, photo_id: pre.photo_id, expected_version: 0, confirmation: "ABANDON_UNFINISHED_UPLOAD", idempotency_key: randomUUID() });
    if (mode === "revoke-session") {
      await f.db.c.query('ALTER TABLE "Session" DISABLE TRIGGER guard_admit');
      await f.db.c.query('UPDATE "Session" SET revoked_at=clock_timestamp() WHERE id=$1', [f.session]);
      await f.db.c.query('ALTER TABLE "Session" ENABLE TRIGGER guard_admit');
    }
    release();
    if (mode === "revoke-session") await expect(inFlight).rejects.toThrow("FORBIDDEN");
    else {
      const result = await inFlight;
      expect(result.pending).toEqual([]);
      expect(result.selected[0]?.state).toBe(mode === "finalize" ? "FINALIZED" : "ABSENT");
      expect(result.photos).toHaveLength(mode === "finalize" ? 1 : 0);
    }
    expect(probe.mock.calls).toEqual([[staging]]);
  } finally { release(); await inFlight?.catch(() => {}); await f.close(); }
});
