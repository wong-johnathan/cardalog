import { test, expect, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { resolve } from "node:path";
import { chromium, type Browser } from "@playwright/test";
import pg from "pg";
import { listingsFixture } from "../db/listings/fixture";
import { hashOpaqueToken } from "../../src/server/auth/token";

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

async function start(url: string, key: Buffer, port: number) {
  const child = spawn(resolve("node_modules/.bin/next"), ["start", "--hostname", "127.0.0.1", "--port", String(port)], {
    env: {
      ...process.env,
      NODE_ENV: "production",
      DATABASE_URL: url,
      LISTINGS_PREVIEW_KEY: key.toString("hex"),
      CARDALOG_TRUSTED_ORIGIN: `http://127.0.0.1:${port}`,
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
