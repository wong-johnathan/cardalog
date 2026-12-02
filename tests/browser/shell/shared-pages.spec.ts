import { expect, test, type Page } from "@playwright/test";

const owner = "10000000-0000-4000-8000-000000000001";
const counterpart = "10000000-0000-4000-8000-000000000002";
const activeId = "20000000-0000-4000-8000-000000000001";
const detachedId = "20000000-0000-4000-8000-000000000002";
const listing = "30000000-0000-4000-8000-000000000001";
const message = "40000000-0000-4000-8000-000000000001";
const deletedMessage = "40000000-0000-4000-8000-000000000002";
const report = "50000000-0000-4000-8000-000000000001";
const date = "2026-12-02T00:00:00Z";
const user = { id: owner, display_name: "Synthetic collector", operator: false, email_verified: false, has_password: true, google_linked: false };
const emptyPrefs = { preferred_game: null, profile_public: false, inventory_public: false };
const success = (data: unknown) => ({ ok: true, data });

async function authenticated(page: Page, flags: { operator?: boolean; email_verified?: boolean } = {}) {
  await page.route("**/api/auth/session", route => route.fulfill({ json: success({ authenticated: true, user: { ...user, ...flags } }) }));
}

test("anonymous account and non-operator queue never load private data", async ({ page }) => {
  let reads = 0;
  await page.route("**/api/account/preferences", async route => { reads++; await route.fulfill({ status: 401, json: { ok: false, error: { code: "UNAUTHENTICATED" } } }); });
  await page.route("**/api/auth/session", route => route.fulfill({ json: success({ authenticated: false, password_auth_enabled: true }) }));
  await page.goto("/account");
  await expect(page.getByText("Sign in to view this private area.", { exact: false })).toBeVisible();
  expect(reads).toBe(0);
  await page.unroute("**/api/auth/session");
  await authenticated(page);
  await page.route("**/api/reports", async route => { reads++; await route.fulfill({ status: 403, json: { ok: false, error: { code: "FORBIDDEN" } } }); });
  await page.goto("/moderation");
  await expect(page.getByText("You do not have access to this area.")).toBeVisible();
  expect(reads).toBe(0);
});

test("account supports four game preferences and sharing is disabled until verified", async ({ page }) => {
  await authenticated(page);
  let writes = 0;
  await page.route("**/api/account/preferences", async route => {
    if (route.request().method() === "GET") return route.fulfill({ json: success(emptyPrefs) });
    writes++;
    expect(route.request().method()).toBe("PUT");
    expect(route.request().headers()["x-csrf-token"]).toBe("synthetic-csrf");
    expect(route.request().postDataJSON()).toEqual({ ...emptyPrefs, preferred_game: "RIFTBOUND" });
    return route.fulfill({ json: success({ ...emptyPrefs, preferred_game: "RIFTBOUND" }) });
  });
  await page.goto("/account");
  await expect(page.getByLabel("Preferred game")).toBeVisible();
  await expect(page.getByLabel("Share my profile publicly")).toBeDisabled();
  await expect(page.getByLabel("Share my inventory publicly")).toBeDisabled();
  await expect(page.getByLabel("Preferred game").locator("option")).toHaveCount(5);
  await page.getByLabel("Preferred game").selectOption("RIFTBOUND");
  await page.evaluate(() => { document.cookie = "cardalog_csrf=synthetic-csrf; Path=/"; });
  await page.getByRole("button", { name: "Save preferences" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Your preferences were saved." })).toBeVisible();
  await expect(page.getByRole("button", { name: "Request account deletion" })).toBeDisabled();
  expect(writes).toBe(1);
});

test("messages sends through guarded API; a detached thread is read-only and hidden after auth loss", async ({ page }) => {
  let signedIn = true;
  await page.route("**/api/auth/session", route => route.fulfill({ json: success(signedIn ? { authenticated: true, user } : { authenticated: false, password_auth_enabled: true }) }));
  const active = { conversation_id: activeId, listing_id: listing, buyer_id: owner, seller_id: counterpart,
    unread_count: 1, last_message_at: date };
  const detached = { state: "DETACHED_DELETED_COUNTERPARTY", conversation_id: detachedId, owner_id: owner, owner_role: "BUYER",
    variant_id: listing, unread_count: 1, last_message_at: date };
  const { last_message_at: _activeDate, ...activeSummary } = active;
  const { last_message_at: _detachedDate, ...detachedSummary } = detached;
  void _activeDate; void _detachedDate;
  const activeDetail = { ...activeSummary, messages: [
    { message_id: message, conversation_id: activeId, sender_id: counterpart, kind: "TEXT", body: "Synthetic message", created_at: date },
  ] };
  const detachedDetail = { ...detachedSummary, messages: [
    { message_id: deletedMessage, conversation_id: detachedId, author_kind: "DELETED_COUNTERPARTY", kind: "NEUTRAL", body: null, created_at: date },
  ] };
  await page.route("**/api/messages/threads", route => route.fulfill({ json: success([active, detached]) }));
  await page.route("**/api/messages/thread?*", route => route.fulfill({ json: success(new URL(route.request().url()).searchParams.get("conversation_id") === activeId ? activeDetail : detachedDetail) }));
  let sends = 0;
  await page.route("**/api/messages/send", async route => {
    sends++;
    const request = route.request().postDataJSON();
    expect(request).toMatchObject({ conversation_id: activeId, body: "Synthetic reply" });
    expect(request.idempotency_key).toMatch(/^[0-9a-f-]{36}$/);
    return route.fulfill({ json: success({ ...activeDetail, messages: [...activeDetail.messages,
      { message_id: deletedMessage, conversation_id: activeId, sender_id: owner, kind: "TEXT", body: request.body, created_at: date }] }) });
  });
  await page.goto(`/messages?conversation_id=${activeId}`);
  await expect(page.getByText("Synthetic message", { exact: true })).toBeVisible();
  await page.getByLabel("Message", { exact: true }).fill("Synthetic reply");
  await page.getByRole("button", { name: "Send message" }).click();
  await expect(page.getByText("Synthetic reply", { exact: true })).toBeVisible();
  expect(sends).toBe(1);
  await page.getByRole("button", { name: "Deleted counterparty · archived", exact: false }).click();
  await expect(page.getByText("Content unavailable", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Send message" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Report message" })).toHaveCount(0);
  signedIn = false;
  await page.evaluate(() => window.dispatchEvent(new Event("cardalog-auth-changed")));
  await expect(page.getByText("Sign in to view this private area.", { exact: false })).toBeVisible();
  await expect(page.getByText("Content unavailable", { exact: true })).toHaveCount(0);
  expect(sends).toBe(1);
});

test("operator message report shows only reported evidence and no invented action", async ({ page }) => {
  await authenticated(page, { operator: true });
  const row = { report_id: report, reporter_id: owner, target_kind: "MESSAGE", target_id: message, reason: "Synthetic reason", status: "OPEN" };
  await page.route("**/api/reports", route => route.fulfill({ json: success([row]) }));
  await page.route("**/api/reports?*", route => route.fulfill({ json: success({ report: row, target: {
    target_kind: "MESSAGE", message_id: message, conversation_id: activeId, listing_id: listing, kind: "TEXT", body: "Synthetic reported content", created_at: date,
  }, actions: [] }) }));
  await page.goto("/moderation");
  await page.getByRole("button", { name: "MESSAGE · OPEN", exact: false }).click();
  await expect(page.getByText("Synthetic reported content", { exact: true })).toBeVisible();
  await expect(page.getByText("The current API does not provide a moderation action", { exact: false })).toBeVisible();
  await expect(page.getByRole("button", { name: "Disable user" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Hide listing" })).toHaveCount(0);
});
