import { test, expect, vi } from "vitest";
import { randomBytes, randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { resolve } from "node:path";
import { chromium, type Browser, type BrowserContext } from "@playwright/test";
import { socialFixture } from "../db/social/fixture";
import { jpeg, photosFixture } from "../db/photos/fixture";
import { hashOpaqueToken } from "../../src/server/auth/token";
import pg from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../../src/server/generated/prisma/client";
import { provisionValidatorOwners } from "../../prisma/provision-validator-owners";
import { entrySignatures, provisionGuardOwner } from "../../prisma/provision-guard-owner";
import { jobSignatures, provisionJobOwner } from "../../prisma/provision-job-owner";
import { kernelFixture } from "../db/transactions/kernel-fixture";
import { observeCommittedWrites } from "../db/transactions/write-observer";

vi.mock("server-only", () => ({}));

async function freePort() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No loopback port");
  await new Promise<void>((done, reject) => server.close(error => error ? reject(error) : done()));
  return address.port;
}

async function stop(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const closed = once(child, "close");
  child.kill("SIGTERM");
  const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
  try { await closed; } finally { clearTimeout(timer); }
}

async function start(url: string, port: number, extraEnv: Record<string, string> = {}) {
  const child = spawn(resolve("node_modules/.bin/next"), ["start", "--hostname", "127.0.0.1", "--port", String(port)], {
    env: {
      ...process.env,
      NODE_ENV: "production",
      DATABASE_URL: url,
      CARDALOG_TRUSTED_ORIGIN: `http://127.0.0.1:${port}`,
      ...extraEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    await new Promise<void>((done, reject) => {
      const timer = setTimeout(() => reject(new Error("Built server readiness timeout")), 15000);
      const collect = (chunk: Buffer) => {
        if (chunk.toString().includes("Ready in")) { clearTimeout(timer); done(); }
      };
      child.stdout.on("data", collect);
      child.stderr.on("data", collect);
      child.once("error", error => { clearTimeout(timer); reject(error); });
      child.once("exit", code => { clearTimeout(timer); reject(new Error(`Built server exited ${code}`)); });
    });
    return child;
  } catch (error) { await stop(child); throw error; }
}

async function authenticatedContext(browser: Browser, origin: string, token: string): Promise<BrowserContext> {
  const context = await browser.newContext();
  await context.addCookies([{ name: "cardalog_session", value: token, url: origin, httpOnly: true, sameSite: "Lax" }]);
  const page = await context.newPage();
  expect((await page.goto(origin))?.status()).toBe(200);
  return context;
}

async function post(context: BrowserContext, origin: string, path: string, body: unknown) {
  const page = context.pages()[0]!;
  const seen = page.waitForRequest(request => request.url() === origin + path && request.method() === "POST");
  const result = await page.evaluate(async ({ path, body }) => {
    const response = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  }, { path, body });
  const request = await seen;
  const headers = await request.allHeaders();
  expect(headers.origin).toBe(origin);
  expect(headers["sec-fetch-site"]).toBe("same-origin");
  return result;
}

async function dealsBrowserFixture() {
  const f = await kernelFixture();
  const token = `r14-deal-${randomUUID()}`;
  await f.db.c.query('UPDATE "Session" SET token_hash=$1,expires_at=now()+interval \'1 hour\' WHERE id=$2', [hashOpaqueToken(token), f.session]);
  await f.db.c.query('UPDATE "Listing" SET quantity=3 WHERE id=$1', [f.ids.listing]);
  const suffix = randomUUID().replaceAll("-", "");
  const role = `r14d_${suffix}`, guard = `r14g_${suffix}`, job = `r14j_${suffix}`;
  const validators = { domain: `r14vd_${suffix}`, catalogue: `r14vc_${suffix}`, retention: `r14vr_${suffix}` };
  const roles = [role, guard, job, ...Object.values(validators)];
  const admin = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL }); await admin.connect();
  const password = randomBytes(24).toString("hex");
  for (const name of roles) await admin.query(`CREATE ROLE "${name}" ${name === role ? `LOGIN PASSWORD '${password}'` : "NOLOGIN"} NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`);
  const url = new URL(process.env.TEST_DATABASE_URL!); url.username = role; url.password = password;
  const settings = { connectionString: url.toString(), options: `-c search_path=${f.db.schema}` };
  const runtime = new PrismaClient({ adapter: new PrismaPg(settings, { schema: f.db.schema }) });
  let flush: (() => Promise<void>) | undefined;
  const close = async () => {
    await runtime.$disconnect(); await f.db.c.query("ROLLBACK"); await flush?.(); await f.close();
    try { for (const name of roles) { await admin.query(`DROP OWNED BY "${name}"`); await admin.query(`DROP ROLE "${name}"`); } } finally { await admin.end(); }
  };
  try {
    await f.db.c.query("BEGIN");
    for (const { tablename } of (await f.db.c.query('SELECT tablename FROM pg_tables WHERE schemaname=$1 AND tablename<>\'ProviderApproval\'', [f.db.schema])).rows) await f.db.c.query(`ALTER TABLE "${tablename}" ENABLE TRIGGER guard_admit`);
    await f.db.c.query('ALTER TABLE "MutationReceipt" ENABLE TRIGGER guard_fresh_receipt');
    await f.db.c.query("COMMIT");
    await provisionValidatorOwners(f.db.c, f.db.schema, validators);
    await provisionGuardOwner(f.db.c, f.db.schema, guard);
    await provisionJobOwner(f.db.c, f.db.schema, job, guard);
    await f.db.c.query("BEGIN");
    await f.db.c.query(`INSERT INTO "${f.db.schema}_guard".command VALUES ($1,'DealReserve.v1','DEAL',1)`, [role]);
    await f.db.c.query(`GRANT USAGE ON SCHEMA "${f.db.schema}" TO "${role}"`);
    await f.db.c.query(`GRANT EXECUTE ON FUNCTION require_read_committed_v1(),valid_cost(bigint,"CostProvenance"),${entrySignatures.join(",")},${jobSignatures.join(",")} TO "${role}"`);
    await f.db.c.query(`GRANT SELECT ON "WorkerJob","Session","User","Variant","Printing","Card","VariantPolicy","KeepOverride","CostCorrection","FinancialCorrection","StockAdjustmentAllocation","MutationPrincipal","MutationReceipt","StockVersion","StockAdjustment","Outbox","Listing","Reservation","ReservationRevision","ReservationAllocation","Lot","LedgerEntry","Transfer","SaleAllocation" TO "${role}"`);
    await f.db.c.query(`GRANT INSERT ON "Lot","KeepOverride","CostCorrection","FinancialCorrection","StockAdjustment","StockAdjustmentAllocation","Outbox","MutationReceipt","Reservation","ReservationRevision","ReservationAllocation","Transfer","SaleAllocation","LedgerEntry" TO "${role}"`);
    await f.db.c.query(`GRANT UPDATE ON "Lot","KeepOverride","StockVersion","Listing","Reservation" TO "${role}"`);
    await f.db.c.query("COMMIT");
    flush = await observeCommittedWrites(f.db.c, f.db.schema);
    return { ...f, roleUrl: url.toString(), settings, key: Buffer.alloc(32, 7), token, close };
  } catch (error) { await close(); throw error; }
}

test("fresh built F3 social routes accept genuine browser same-origin writes and reject spoofed origins before effects", async () => {
  const f = await socialFixture();
  let child: ChildProcess | undefined;
  let browser: Browser | undefined;
  const contexts: BrowserContext[] = [];
  try {
    await f.db.c.query('ALTER TABLE "Listing" DISABLE TRIGGER guard_admit');
    await f.db.c.query('UPDATE "Listing" SET quantity=3 WHERE id=$1', [f.ids.listing]);
    await f.db.c.query('ALTER TABLE "Listing" ENABLE TRIGGER guard_admit');
    const runtime = new URL(f.roleUrl);
    runtime.searchParams.set("options", f.settings.options);
    const port = await freePort();
    child = await start(runtime.toString(), port);
    const origin = `http://127.0.0.1:${port}`;
    browser = await chromium.launch({
      ...(process.env.CHROMIUM_EXECUTABLE_PATH ? { executablePath: process.env.CHROMIUM_EXECUTABLE_PATH } : {}),
      args: ["--no-sandbox", "--disable-dev-shm-usage"],
    });
    const buyer = await authenticatedContext(browser, origin, f.tokens.buyer); contexts.push(buyer);
    const seller = await authenticatedContext(browser, origin, f.tokens.seller); contexts.push(seller);
    const operator = await authenticatedContext(browser, origin, f.tokens.operator); contexts.push(operator);

    const enquiryKey = `r14-enquire-${randomUUID()}`;
    const enquiry = await post(buyer, origin, "/api/messages/enquire", { listing_id: f.ids.listing, idempotency_key: enquiryKey });
    expect(enquiry.status).toBe(200);
    const conversationId = enquiry.body.data.conversation_id as string;
    const sent = await post(seller, origin, "/api/messages/send", { conversation_id: conversationId, body: "R14 seller reply", idempotency_key: `r14-send-${randomUUID()}` });
    expect(sent.status).toBe(200);
    const messageId = sent.body.data.messages.at(-1).message_id as string;
    const read = await post(buyer, origin, "/api/messages/read", { conversation_id: conversationId, last_read_message_id: messageId, idempotency_key: `r14-read-${randomUUID()}` });
    expect(read.status).toBe(200);

    const review = await post(buyer, origin, "/api/reviews", { reservation_id: f.ids.reservation, rating: 5, body: "R14 trust", idempotency_key: `r14-review-${randomUUID()}` });
    expect(review.status).toBe(200);
    const report = await post(buyer, origin, "/api/reports", { target_kind: "USER", target_id: f.third, reason: "R14 report", idempotency_key: `r14-report-${randomUUID()}` });
    expect(report.status).toBe(200);
    const acted = await post(operator, origin, "/api/moderation/act", { report_id: report.body.data.report_id, action: "DISABLE_USER", reason: "R14 action", idempotency_key: `r14-act-${randomUUID()}` });
    expect(acted.status).toBe(200);
    const listingReport = await post(buyer, origin, "/api/reports", { target_kind: "LISTING", target_id: f.ids.listing, reason: "R17 positive stock", idempotency_key: `r17-report-${randomUUID()}` });
    expect(listingReport.status).toBe(200);
    const hidden = await post(operator, origin, "/api/moderation/act", { report_id: listingReport.body.data.report_id, action: "HIDE_LISTING", reason: "R17 confirmed", idempotency_key: `r17-act-${randomUUID()}` });
    expect(hidden.status).toBe(200);
    expect(hidden.body.data).toMatchObject({ report_id: listingReport.body.data.report_id, action: "HIDE_LISTING", effect: "HIDE_LISTING", reason: "R17 confirmed" });

    const durable = (await f.db.c.query(`SELECT
      (SELECT count(*)::int FROM "Conversation" WHERE id=$1) conversations,
      (SELECT count(*)::int FROM "Message" WHERE conversation_id=$1) messages,
      (SELECT count(*)::int FROM "ReadWatermark" WHERE conversation_id=$1 AND user_id=$2) watermarks,
      (SELECT count(*)::int FROM "Review" WHERE id=$3) reviews,
      (SELECT count(*)::int FROM "Report" WHERE id=$4 AND status='RESOLVED') reports,
      (SELECT count(*)::int FROM "ModerationAction" WHERE report_id=$4) actions,
      (SELECT (disabled_at IS NOT NULL)::int FROM "User" WHERE id=$5) disabled`,
      [conversationId, f.ids.buyer, review.body.data.review_id, report.body.data.report_id, f.third])).rows[0];
    expect(durable).toEqual({ conversations: 1, messages: 2, watermarks: 1, reviews: 1, reports: 1, actions: 1, disabled: 1 });
    expect((await f.db.c.query(`SELECT
      (SELECT count(*)::int FROM "Report" WHERE id=$1 AND status='RESOLVED') reports,
      (SELECT count(*)::int FROM "ModerationAction" WHERE report_id=$1 AND operator_id=$2 AND action='HIDE_LISTING' AND effect='HIDE_LISTING' AND reason='R17 confirmed') actions,
      (SELECT count(*)::int FROM "MutationReceipt" WHERE command='ModerationAct.v1' AND resource_id=$3) receipts,
      (SELECT quantity FROM "Listing" WHERE id=$4) quantity,
      (SELECT status FROM "Listing" WHERE id=$4) status,
      (SELECT version FROM "Listing" WHERE id=$4) version`,
      [listingReport.body.data.report_id, f.operator, hidden.body.data.action_id, f.ids.listing])).rows[0]).toEqual({
      reports: 1, actions: 1, receipts: 1, quantity: 0, status: "CLOSED", version: 1,
    });

    const beforeDenied = await f.db.c.query('SELECT count(*)::int reports FROM "Report"');
    for (const headers of [
      { "content-type": "application/json", cookie: `cardalog_session=${f.tokens.buyer}` },
      { "content-type": "application/json", cookie: `cardalog_session=${f.tokens.buyer}`, origin: "https://attacker.invalid" },
      { "content-type": "application/json", cookie: `cardalog_session=${f.tokens.buyer}`, origin, "sec-fetch-site": "cross-site" },
      { "content-type": "application/json", cookie: `cardalog_session=${f.tokens.buyer}`, origin: "https://attacker.invalid", "x-forwarded-host": "attacker.invalid", "x-forwarded-proto": "https" },
    ]) {
      const denied = await fetch(`${origin}/api/reports`, { method: "POST", headers, body: JSON.stringify({ target_kind: "LISTING", target_id: f.ids.listing, reason: "denied", idempotency_key: randomUUID() }) });
      expect(denied.status).toBe(403);
      expect(await denied.json()).toEqual({ ok: false, error: { code: "FORBIDDEN" } });
    }
    expect(await f.db.c.query('SELECT count(*)::int reports FROM "Report"')).toEqual(beforeDenied);
  } finally {
    await Promise.all(contexts.map(context => context.close().catch(() => {})));
    await browser?.close();
    if (child) await stop(child);
    await f.close();
  }
}, 60_000);

test("fresh built photo route accepts a genuine browser same-origin presign and denies hostile origins without effects", async () => {
  const token = `r14-photo-${randomUUID()}`;
  const f = await photosFixture({ seed: async (c, ids) => {
    await c.query('UPDATE "Session" SET token_hash=$1 WHERE user_id=$2', [hashOpaqueToken(token), ids.seller]);
  } });
  let child: ChildProcess | undefined;
  let browser: Browser | undefined;
  let context: BrowserContext | undefined;
  try {
    const runtime = new URL(f.runtimeConnectionString);
    runtime.searchParams.set("options", `-c search_path=${f.db.schema}`);
    const port = await freePort();
    child = await start(runtime.toString(), port, {
      LISTINGS_PREVIEW_KEY: f.key.toString("hex"),
      OBJECT_STORAGE_ENDPOINT: f.s3.endpoint,
      OBJECT_STORAGE_REGION: f.s3.region,
      OBJECT_STORAGE_BUCKET: f.s3.bucket,
      OBJECT_STORAGE_ACCESS_KEY_ID: f.s3.accessKeyId,
      OBJECT_STORAGE_SECRET_ACCESS_KEY: f.s3.secretAccessKey,
    });
    const origin = `http://127.0.0.1:${port}`;
    browser = await chromium.launch({
      ...(process.env.CHROMIUM_EXECUTABLE_PATH ? { executablePath: process.env.CHROMIUM_EXECUTABLE_PATH } : {}),
      args: ["--no-sandbox", "--disable-dev-shm-usage"],
    });
    context = await authenticatedContext(browser, origin, token);
    const before = (await f.db.c.query('SELECT count(*)::int photos FROM "ListingPhoto"')).rows[0];
    const presign = await post(context, origin, "/api/photos/presign", {
      listing_id: f.ids.listing,
      content_type: "image/jpeg",
      size_bytes: jpeg(8).byteLength,
      label: "R14 browser photo",
      idempotency_key: `r14-photo-${randomUUID()}`,
    });
    expect(presign.status).toBe(200);
    expect(presign.body.data).toMatchObject({ photo_id: expect.any(String), upload_url: expect.any(String), finalize_token: expect.any(String) });
    expect((await f.db.c.query('SELECT count(*)::int photos FROM "ListingPhoto"')).rows[0].photos).toBe(before.photos + 1);
    expect((await f.db.c.query('SELECT count(*)::int receipts FROM "MutationReceipt" WHERE command=\'ListingPhotoPresign.v1\'')).rows[0].receipts).toBe(1);

    const deniedBefore = await f.db.c.query('SELECT count(*)::int photos FROM "ListingPhoto"');
    const denied = await fetch(`${origin}/api/photos/presign`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: `cardalog_session=${token}`, origin: "https://attacker.invalid", "x-forwarded-host": "attacker.invalid", "x-forwarded-proto": "https" },
      body: JSON.stringify({ listing_id: f.ids.listing, content_type: "image/jpeg", size_bytes: jpeg(8).byteLength, label: "denied", idempotency_key: randomUUID() }),
    });
    expect(denied.status).toBe(403);
    expect(await denied.json()).toEqual({ ok: false, error: { code: "FORBIDDEN" } });
    const forwardedDenied = await fetch(`${origin}/api/photos/presign`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: `cardalog_session=${token}`,
        origin: origin.replace("http:", "https:"),
        "x-forwarded-proto": "https",
      },
      body: JSON.stringify({ listing_id: f.ids.listing, content_type: "image/jpeg", size_bytes: jpeg(8).byteLength, label: "forwarded denied", idempotency_key: randomUUID() }),
    });
    expect(forwardedDenied.status).toBe(403);
    expect(await forwardedDenied.json()).toEqual({ ok: false, error: { code: "FORBIDDEN" } });
    expect(await f.db.c.query('SELECT count(*)::int photos FROM "ListingPhoto"')).toEqual(deniedBefore);
  } finally {
    await context?.close().catch(() => {});
    await browser?.close();
    if (child) await stop(child);
    await f.close();
  }
}, 60_000);

test("fresh built deal route accepts genuine browser preview/reserve and denies hostile origins without effects", async () => {
  const f = await dealsBrowserFixture();
  let child: ChildProcess | undefined;
  let browser: Browser | undefined;
  let context: BrowserContext | undefined;
  try {
    const runtime = new URL(f.roleUrl);
    runtime.searchParams.set("options", f.settings.options);
    const port = await freePort();
    child = await start(runtime.toString(), port, { DEALS_PREVIEW_KEY: f.key.toString("hex") });
    const origin = `http://127.0.0.1:${port}`;
    browser = await chromium.launch({ ...(process.env.CHROMIUM_EXECUTABLE_PATH ? { executablePath: process.env.CHROMIUM_EXECUTABLE_PATH } : {}), args: ["--no-sandbox", "--disable-dev-shm-usage"] });
    context = await authenticatedContext(browser, origin, f.token);
    const preview = await post(context, origin, "/api/transactions/preview", { listing_id: f.ids.listing, buyer_id: f.ids.buyer, quantity: 1, agreed_unit_price_cents: "150", expected_listing_version: 0, expected_stock_version: 0 });
    expect(preview.status).toBe(200);
    const reserved = await post(context, origin, "/api/transactions/reserve", { preview_token: preview.body.data.preview_token, idempotency_key: `r14-reserve-${randomUUID()}` });
    expect(reserved.status).toBe(200);
    const reservationId = reserved.body.data.current.reservation_id as string;
    expect((await f.db.c.query('SELECT count(*)::int n FROM "Reservation" WHERE id=$1 AND status=\'PENDING\'', [reservationId])).rows[0].n).toBe(1);
    expect((await f.db.c.query('SELECT count(*)::int n FROM "MutationReceipt" WHERE command=\'DealReserve.v1\' AND resource_id=$1', [reservationId])).rows[0].n).toBe(1);
    const before = await f.db.c.query('SELECT count(*)::int reservations FROM "Reservation"');
    const denied = await fetch(`${origin}/api/transactions/preview`, { method: "POST", headers: { "content-type": "application/json", cookie: `cardalog_session=${f.token}`, origin: "https://attacker.invalid", "x-forwarded-host": "attacker.invalid", "x-forwarded-proto": "https" }, body: JSON.stringify({ listing_id: f.ids.listing, buyer_id: f.ids.buyer, quantity: 1, agreed_unit_price_cents: "150", expected_listing_version: 1, expected_stock_version: 1 }) });
    expect(denied.status).toBe(403);
    expect(await denied.json()).toEqual({ ok: false, error: { code: "FORBIDDEN" } });
    const forwardedDenied = await fetch(`${origin}/api/transactions/preview`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: `cardalog_session=${f.token}`, origin: origin.replace("http:", "https:"), "x-forwarded-proto": "https" },
      body: JSON.stringify({ listing_id: f.ids.listing, buyer_id: f.ids.buyer, quantity: 1, agreed_unit_price_cents: "150", expected_listing_version: 1, expected_stock_version: 1 }),
    });
    expect(forwardedDenied.status).toBe(403);
    expect(await forwardedDenied.json()).toEqual({ ok: false, error: { code: "FORBIDDEN" } });
    expect(await f.db.c.query('SELECT count(*)::int reservations FROM "Reservation"')).toEqual(before);
  } finally {
    await context?.close().catch(() => {});
    await browser?.close();
    if (child) await stop(child);
    await f.close();
  }
}, 60_000);
