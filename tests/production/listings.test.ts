import { test, expect, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { resolve } from "node:path";
import { chromium, type Browser } from "@playwright/test";
import pg from "pg";
import { listingsFixture } from "../db/listings/fixture";
import { photosFixture, jpeg } from "../db/photos/fixture";
import { hashOpaqueToken } from "../../src/server/auth/token";
import type { PresignConfig } from "../../src/server/photos/s3";

// Only the fixture imports server-only code into Vitest. The built server is a
// separate process, with no mocks, interception, module aliases or test flags.
vi.mock("server-only", () => ({}));

async function freePort() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No loopback port");
  await new Promise<void>((done, reject) => server.close((error) => error ? reject(error) : done()));
  return address.port;
}

async function stop(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const closed = once(child, "close");
  child.kill("SIGTERM");
  const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
  try { await closed; } finally { clearTimeout(timer); }
}

async function start(url: string, key: Buffer, port: number, s3?: PresignConfig) {
  const child = spawn(resolve("node_modules/.bin/next"), ["start", "--hostname", "127.0.0.1", "--port", String(port)], {
    env: {
      ...process.env,
      NODE_ENV: "production",
      DATABASE_URL: url,
      LISTINGS_PREVIEW_KEY: key.toString("hex"),
      CARDALOG_TRUSTED_ORIGIN: `http://127.0.0.1:${port}`,
      ...(s3 ? {
        OBJECT_STORAGE_ENDPOINT: s3.endpoint,
        OBJECT_STORAGE_REGION: s3.region,
        OBJECT_STORAGE_BUCKET: s3.bucket,
        OBJECT_STORAGE_ACCESS_KEY_ID: s3.accessKeyId,
        OBJECT_STORAGE_SECRET_ACCESS_KEY: s3.secretAccessKey,
      } : {}),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.pipe(process.stdout);
  child.stderr.pipe(process.stderr);
  try {
    await new Promise<void>((done, reject) => {
      const timer = setTimeout(() => reject(new Error("Built server readiness timeout")), 15000);
      const collect = (chunk: Buffer) => {
        if (chunk.toString().includes("Ready in")) { clearTimeout(timer); done(); }
      };
      child.stdout.on("data", collect);
      child.stderr.on("data", collect);
      child.once("error", (error) => { clearTimeout(timer); reject(error); });
      child.once("exit", (code) => { clearTimeout(timer); reject(new Error(`Built server exited ${code}`)); });
    });
    return child;
  } catch (error) { await stop(child); throw error; }
}

async function counts(c: pg.Client) {
  // Every application table, not just Listing: denial must commit no side effect.
  const tables = await c.query<{ tablename: string }>("SELECT tablename FROM pg_tables WHERE schemaname=current_schema() ORDER BY tablename");
  const result: Record<string, number> = {};
  for (const { tablename } of tables.rows) {
    result[tablename] = (await c.query(`SELECT count(*)::int n FROM "${tablename.replaceAll('"', '""')}"`)).rows[0].n;
  }
  return result;
}

test("built listing route preserves verification, authentication, CSRF and restricted LOGIN with zero writes", async () => {
  const token = `production-${randomUUID()}`;
  const f = await listingsFixture({ seed: async (c, ids) => {
    await c.query('UPDATE "User" SET google_sub=NULL WHERE id=$1', [ids.seller]);
    await c.query('UPDATE "Session" SET token_hash=$1 WHERE user_id=$2', [hashOpaqueToken(token), ids.seller]);
  } });
  let child: ChildProcess | undefined;
  let browser: Browser | undefined;
  try {
    const login = new pg.Client({ connectionString: f.runtimeUrl });
    await login.connect();
    try {
      const identity = (await login.query("SELECT session_user, current_user, rolsuper, rolcreaterole, rolcreatedb, rolbypassrls FROM pg_roles WHERE rolname=current_user")).rows[0];
      expect(identity).toEqual({ session_user: f.role, current_user: f.role, rolsuper: false, rolcreaterole: false, rolcreatedb: false, rolbypassrls: false });
      await expect(login.query('INSERT INTO "User"(id) VALUES (gen_random_uuid())')).rejects.toMatchObject({ code: "42501" });
    } finally { await login.end(); }

    browser = await chromium.launch({
      ...(process.env.CHROMIUM_EXECUTABLE_PATH ? { executablePath: process.env.CHROMIUM_EXECUTABLE_PATH } : {}),
      args: ["--no-sandbox", "--disable-dev-shm-usage"],
    }); // Missing Chromium is a hard failure, never a skip/download.
    const port = await freePort();
    child = await start(f.runtimeUrl, f.key, port);
    const origin = `http://127.0.0.1:${port}`;
    const context = await browser.newContext();
    await context.addCookies([{ name: "cardalog_session", value: token, url: origin, httpOnly: true, sameSite: "Lax" }]);
    const page = await context.newPage();
    expect((await page.goto(origin))?.status()).toBe(200);
    const body = { variant_id: f.ids.variant, condition: "NM" as const, quantity: 1, unit_price_cents: "99", expected_stock_version: 0, idempotency_key: "production-verification" };
    const before = await counts(f.db.c);
    await expect(f.service.create(body)).rejects.toThrow("VERIFICATION_REQUIRED");
    const sessionRead = await context.request.get(`${origin}/api/listings`);
    expect(sessionRead.status()).toBe(200);
    const verifiedDenial = await page.evaluate(async (payload) => {
      const response = await fetch("/api/listings", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
      return { status: response.status, body: await response.json() };
    }, body);
    const after = await counts(f.db.c);
    const anonymous = await fetch(`${origin}/api/listings`, { method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify(body) });
    const anonymousBody = await anonymous.json();
    console.log(JSON.stringify({ boundary: "fresh production build / next start / Chromium / opaque cookie / restricted LOGIN", response: verifiedDenial, anonymous: { status: anonymous.status, body: anonymousBody }, before, after }));
    expect(after).toEqual(before);
    expect(verifiedDenial).toEqual({ status: 403, body: { ok: false, error: { code: "VERIFICATION_REQUIRED" } } });

    expect(anonymous.status).toBe(401);
    expect(anonymousBody).toEqual({ ok: false, error: { code: "UNAUTHENTICATED" } });
    for (const headers of [{}, { origin: "https://attacker.invalid" }, { origin, "sec-fetch-site": "cross-site" }]) {
      const denied = await fetch(`${origin}/api/listings`, { method: "POST", headers: { ...headers, "content-type": "application/json", cookie: `cardalog_session=${token}` }, body: JSON.stringify(body) });
      expect(denied.status).toBe(403);
      expect(await denied.json()).toEqual({ ok: false, error: { code: "FORBIDDEN" } });
    }
    expect(await counts(f.db.c)).toEqual(before);
  } finally {
    await browser?.close();
    if (child) await stop(child);
    await f.close();
  }
});

test("built photo recovery routes use authenticated same-origin HTTP and the restricted LOGIN", async () => {
  const token = `photo-production-${randomUUID()}`;
  const f = await photosFixture({ seed: async (client, ids) => {
    await client.query('UPDATE "Session" SET token_hash=$1 WHERE user_id=$2', [hashOpaqueToken(token), ids.seller]);
  } });
  let child: ChildProcess | undefined;
  try {
    const pending = await f.service.presign({
      listing_id: f.ids.listing,
      content_type: "image/jpeg",
      size_bytes: jpeg(16).byteLength,
      label: "built-route-pending",
      idempotency_key: randomUUID(),
    });
    const runtime = new URL(f.runtimeConnectionString);
    runtime.searchParams.set("options", `-c search_path=${f.db.schema}`);
    const port = await freePort();
    child = await start(runtime.toString(), f.key, port, f.s3);
    const origin = `http://127.0.0.1:${port}`;
    const headers = { origin, cookie: `cardalog_session=${token}` };

    const uploads = await fetch(`${origin}/api/listings/${f.ids.listing}/photo-uploads`, { headers });
    const uploadsBody = await uploads.json();
    console.log(JSON.stringify({ boundary: "built photo recovery GET", status: uploads.status, body: uploadsBody }));
    expect(uploads.status).toBe(200);
    expect(uploadsBody).toMatchObject({ ok: true, data: { listing_id: f.ids.listing, pending: [{ photo_id: pending.photo_id }] } });

    const reconcile = await fetch(`${origin}/api/photos/reconcile`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ listing_id: f.ids.listing, photo_ids: [pending.photo_id], mutation: null, probe_photo_id: null }),
    });
    expect(reconcile.status).toBe(200);
    expect(await reconcile.json()).toMatchObject({ ok: true, data: { selected: [{ photo_id: pending.photo_id, state: "PENDING" }] } });

    const abandon = await fetch(`${origin}/api/photos/abandon`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ listing_id: f.ids.listing, photo_id: pending.photo_id, expected_version: 0, confirmation: "ABANDON_UNFINISHED_UPLOAD", idempotency_key: randomUUID() }),
    });
    expect(abandon.status).toBe(200);
    expect(await abandon.json()).toMatchObject({ ok: true, data: { abandoned_photo_id: pending.photo_id, current: { selected: [{ photo_id: pending.photo_id, state: "ABANDONED" }] } } });
    const effects = await f.db.c.query(`SELECT
      (SELECT count(*)::int FROM "ListingPhoto" WHERE id=$1) photos,
      (SELECT count(*)::int FROM "PhysicalCleanupQueue" WHERE opaque_ref=$1::text) queues,
      (SELECT count(*)::int FROM "PhysicalCleanupPendingUploadBarrier" b JOIN "PhysicalCleanupQueue" q ON q.id=b.queue_id WHERE q.opaque_ref=$1::text) barriers`, [pending.photo_id]);
    expect(effects.rows[0]).toEqual({ photos: 0, queues: 1, barriers: 1 });

    const beforeRefusals = await f.db.c.query(`SELECT
      (SELECT count(*)::int FROM "ListingPhoto") photos,
      (SELECT count(*)::int FROM "PhysicalCleanupQueue") queues,
      (SELECT count(*)::int FROM "PhysicalCleanupPendingUploadBarrier") barriers,
      (SELECT count(*)::int FROM "MutationReceipt") receipts,
      (SELECT version FROM "Listing" WHERE id=$1) listing_version`, [f.ids.listing]);
    const mutationBodies = {
      reconcile: { listing_id: f.ids.listing, photo_ids: [], mutation: null, probe_photo_id: null },
      abandon: { listing_id: f.ids.listing, photo_id: pending.photo_id, expected_version: 1, confirmation: "ABANDON_UNFINISHED_UPLOAD", idempotency_key: randomUUID() },
    };
    const anonymousGet = await fetch(`${origin}/api/listings/${f.ids.listing}/photo-uploads`, { headers: { origin } });
    expect(anonymousGet.status).toBe(401);
    for (const route of ["reconcile", "abandon"] as const) {
      const anonymous = await fetch(`${origin}/api/photos/${route}`, {
        method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify(mutationBodies[route]),
      });
      expect(anonymous.status).toBe(401);
    }
    const hostile = "http://127.0.0.1:9";
    const crossOriginGet = await fetch(`${origin}/api/listings/${f.ids.listing}/photo-uploads`, { headers: { origin: hostile, cookie: headers.cookie } });
    // Reads are cookie-authorized and do not mutate, so CSRF origin filtering is
    // intentionally mutation-only. Anonymous GET above is the refusal control.
    expect(crossOriginGet.status).toBe(200);
    for (const route of ["reconcile", "abandon"] as const) {
      const denied = await fetch(`${origin}/api/photos/${route}`, {
        method: "POST", headers: { origin: hostile, cookie: headers.cookie, "content-type": "application/json" }, body: JSON.stringify(mutationBodies[route]),
      });
      expect(denied.status).toBe(403);
    }
    expect(await f.db.c.query(`SELECT
      (SELECT count(*)::int FROM "ListingPhoto") photos,
      (SELECT count(*)::int FROM "PhysicalCleanupQueue") queues,
      (SELECT count(*)::int FROM "PhysicalCleanupPendingUploadBarrier") barriers,
      (SELECT count(*)::int FROM "MutationReceipt") receipts,
      (SELECT version FROM "Listing" WHERE id=$1) listing_version`, [f.ids.listing])).toEqual(beforeRefusals);
  } finally {
    if (child) await stop(child);
    await f.close();
  }
});
