import { test, expect, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { resolve } from "node:path";
import { chromium, type Browser, type BrowserContext } from "@playwright/test";
import { socialFixture } from "../db/social/fixture";
import { jpeg, photosFixture } from "../db/photos/fixture";
import { hashOpaqueToken } from "../../src/server/auth/token";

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
    env: { ...process.env, NODE_ENV: "production", DATABASE_URL: url, ...extraEnv },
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

test("fresh built F3 social routes accept genuine browser same-origin writes and reject spoofed origins before effects", async () => {
  const f = await socialFixture();
  let child: ChildProcess | undefined;
  let browser: Browser | undefined;
  const contexts: BrowserContext[] = [];
  try {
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
    expect(await f.db.c.query('SELECT count(*)::int photos FROM "ListingPhoto"')).toEqual(deniedBefore);
  } finally {
    await context?.close().catch(() => {});
    await browser?.close();
    if (child) await stop(child);
    await f.close();
  }
}, 60_000);
