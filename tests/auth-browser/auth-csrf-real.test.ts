// REAL (non-intercepted) browser proof for the auth CSRF fix.
//
// This is the evidence test: it drives `next start` against a real disposable
// PostgreSQL and a real headless Chromium, with NO page.route interception of
// the auth API. It registers a brand-new password account, logs out, logs back
// in and logs out again — asserting the httpOnly session cookie is set and a
// protected page becomes reachable. It only passes when AuthForm.tsx echoes the
// double-submit `cardalog_csrf` cookie into the `X-CSRF-Token` header that B2's
// mutationGuard requires. The intercepted F0 specs (tests/browser/shell) are
// fast feedback only; this file is the real guard evidence.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { chromium, type Browser, type BrowserContext, type Page } from "@playwright/test";
import { authFixture } from "../db/auth/fixture";

const ROOT = "/opt/data/cardalog-team/implementation/worktrees/f1-collection";
const CHROMIUM = process.env.CHROMIUM_EXECUTABLE_PATH ?? "/opt/data/.cache/ms-playwright/chromium-1243/chrome-linux64/chrome";
const PORT = 3115;
// MUST navigate the browser to the SAME host that `next start --hostname` is
// bound to: Next.js reconstructs `request.url` from that hostname, and B2's §8
// gate compares it against the browser's `Origin` header. Navigating to
// `127.0.0.1` while the server runs under `--hostname 127.0.0.1` still fails,
// because NextURL normalises `127.0.0.1` to `localhost` (ownOrigin becomes
// `http://localhost:3115` while Origin stays `http://127.0.0.1:3115`). Running
// `--hostname localhost` and navigating to `http://localhost:3115` keeps the two
// origins identical, so this test exercises the double-submit guard rather than
// the hostname mismatch.
const BASE = `http://localhost:${PORT}`;

let f: Awaited<ReturnType<typeof authFixture>>;
let server: ChildProcess | undefined;
let browser: Browser;

async function waitReady(timeoutMs = 90_000): Promise<void> {
  const start = Date.now();
  for (;;) {
    try {
      const res = await fetch(`${BASE}/api/auth/session`);
      if (res.status > 0) return;
    } catch { /* not up yet */ }
    if (Date.now() - start > timeoutMs) throw new Error("SERVER_NOT_READY");
    await new Promise((r) => setTimeout(r, 250));
  }
}

// The production server reads DATABASE_URL and applies the search_path through
// the connection-string options param (same shape the F1 QA real-server probe
// used). roleSettings is the runtimeFixture role connection config.
function authRoleUrl(settings: { connectionString: string }, schema: string): string {
  const url = new URL(settings.connectionString);
  url.searchParams.set("options", `-c search_path=${schema}`);
  return url.toString();
}

async function hasSessionCookie(context: BrowserContext): Promise<boolean> {
  const cookies = await context.cookies();
  return cookies.some((cookie) => cookie.name === "cardalog_session" && cookie.value !== "");
}

async function readCsrfCookie(page: Page): Promise<string> {
  const token = await page.evaluate(() => {
    const match = document.cookie.match(/(?:^|;\s*)cardalog_csrf=([^;]+)/);
    const value = match?.[1];
    return value ? decodeURIComponent(value) : null;
  });
  if (!token) throw new Error("cardalog_csrf cookie not primed");
  return token;
}

async function logoutViaApi(page: Page): Promise<number> {
  const token = await readCsrfCookie(page);
  return page.evaluate(async (csrf: string) => {
    const res = await fetch("/api/auth/logout", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf },
      credentials: "same-origin",
    });
    return res.status;
  }, token);
}

beforeAll(async () => {
  if (!existsSync(CHROMIUM)) throw new Error(`CHROMIUM_NOT_FOUND: ${CHROMIUM}`);
  f = await authFixture();
  server = spawn("node_modules/.bin/next", ["start", "--port", String(PORT), "--hostname", "localhost"], {
    cwd: ROOT,
    env: {
      ...process.env,
      NODE_ENV: "production",
      DATABASE_URL: authRoleUrl(f.roleSettings, f.db.schema),
      INVENTORY_PREVIEW_KEY: "7".repeat(64),
      DEALS_PREVIEW_KEY: "7".repeat(64),
      AUTH_PASSWORD_ENABLED: "true",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  await waitReady();
  browser = await chromium.launch({ executablePath: CHROMIUM, headless: true });
}, 180_000);

afterAll(async () => {
  await browser?.close();
  server?.kill("SIGTERM");
  await f?.close();
});

describe("real server + real browser: password auth against the CSRF guard", () => {
  test("registration, logout, login and logout all pass the double-submit guard", async () => {
    const email = `csrf-${Date.now()}-${Math.random().toString(36).slice(2)}@example.invalid`;
    const password = "correct-horse-battery-staple";
    const context = await browser.newContext({ baseURL: BASE });
    const page = await context.newPage();

    // 1. First visit with NO session primes the readable CSRF cookie.
    await page.goto(`${BASE}/register?returnTo=/collection`);
    await page.waitForFunction(() => document.cookie.includes("cardalog_csrf"), undefined, { timeout: 15_000 });

    // 2. Real registration through the form; the session cookie is set and the
    //    protected /collection page becomes reachable (no sign-in gate).
    await page.locator('input[name="display_name"]').fill("CSRF Browser Test");
    await page.locator('input[name="email"]').fill(email);
    await page.locator('input[name="password"]').fill(password);
    await page.locator('button[type="submit"]').click();
    await page.waitForURL((url) => url.pathname === "/collection", { timeout: 15_000 });
    await expect.poll(() => hasSessionCookie(context), { timeout: 15_000 }).toBe(true);
    expect(await page.locator("text=Sign in to view this private area").count()).toBe(0);

    // 3. Real logout through the guarded endpoint (CSRF header echoed).
    expect(await logoutViaApi(page)).toBe(200);
    await expect.poll(() => hasSessionCookie(context), { timeout: 15_000 }).toBe(false);

    // 4. Real login through the form (token rotated on logout/login); session
    //    cookie set again and the protected page reachable once more.
    await page.goto(`${BASE}/sign-in?returnTo=/collection`);
    await page.waitForFunction(() => document.cookie.includes("cardalog_csrf"), undefined, { timeout: 15_000 });
    await page.locator('input[name="email"]').fill(email);
    await page.locator('input[name="password"]').fill(password);
    await page.locator('button[type="submit"]').click();
    await page.waitForURL((url) => url.pathname === "/collection", { timeout: 15_000 });
    await expect.poll(() => hasSessionCookie(context), { timeout: 15_000 }).toBe(true);
    expect(await page.locator("text=Sign in to view this private area").count()).toBe(0);

    // 5. Final logout leaves no session cookie.
    expect(await logoutViaApi(page)).toBe(200);
    await expect.poll(() => hasSessionCookie(context), { timeout: 15_000 }).toBe(false);

    await page.close();
    await context.close();
  }, 90_000);
});
