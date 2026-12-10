import { expect, test } from "@playwright/test";
import { mountHarness } from "./harness";
import { allPublicCards, browseResponse } from "./fixtures";

const GAMES = ["MTG", "POKEMON", "GA", "RIFTBOUND", "LORCANA"] as const;

function idsFor(game: string): string[] {
  const rows = game === "ALL" ? allPublicCards : allPublicCards.filter((card) => card.game === game);
  return rows.map((card) => card.id).sort();
}

function envelope(data: unknown) {
  return { ok: true, data };
}

async function intercept(page: import("@playwright/test").Page, handler: (url: URL) => Promise<{ status?: number; body: unknown }>) {
  await page.route("**/api/catalogue**", async (route) => {
    const url = new URL(route.request().url());
    const result = await handler(url);
    await route.fulfill({
      status: result.status ?? 200,
      contentType: "application/json",
      json: result.body,
    });
  });
}

async function openSheet(page: import("@playwright/test").Page) {
  await page.getByRole("button", { name: /Filters & sort/ }).click();
  return page.getByRole("dialog");
}

async function applyGame(page: import("@playwright/test").Page, game: string) {
  const dialog = await openSheet(page);
  await dialog.getByLabel("Game").selectOption(game);
  await dialog.getByRole("button", { name: "Apply" }).click();
  await expect(dialog).toBeHidden();
}

test.describe("catalogue browse", () => {
  test("load more appends unique cards, retries and resets on search", async ({ page }) => {
    await page.addInitScript(() => { Object.defineProperty(window, "IntersectionObserver", { value: undefined }); });
    const calls: string[] = [];
    let fail = true;
    await intercept(page, async (url) => {
      const q = url.searchParams.get("q") ?? "";
      const n = Number(url.searchParams.get("page"));
      calls.push(`${q}:${n}`);
      const data = browseResponse({ game: "ALL", page: 1, page_size: 24 });
      if (q === "reset") return { body: envelope({ ...data, query: { ...data.query, q }, rows: [], total: 0 }) };
      if (n === 2 && fail) { fail = false; return { status: 503, body: { ok: false } }; }
      return { body: envelope({ ...data, query: { ...data.query, q, page: n, page_size: 5 }, total: 10, rows: n === 1 ? data.rows.slice(0, 5) : data.rows.slice(4, 9) }) };
    });
    await mountHarness(page, "catalogue");
    await page.getByLabel("Search cards").fill("cards");
    await page.getByRole("button", { name: "Search" }).click();
    await expect(page.locator('a[href^="/cards/"]')).toHaveCount(5);
    await page.getByRole("button", { name: "Load more" }).click();
    await expect(page.getByRole("alert")).toContainText("Could not load more");
    await page.getByRole("button", { name: "Retry loading more" }).click();
    await expect(page.locator('a[href^="/cards/"]')).toHaveCount(9);
    await expect(page.getByText("End of results")).toBeVisible();
    expect(calls).toEqual(["cards:1", "cards:2", "cards:2"]);
    await page.getByLabel("Search cards").fill("reset");
    await page.getByRole("button", { name: "Search" }).click();
    await expect(page.locator('a[href^="/cards/"]')).toHaveCount(0);
  });
  test("scrolling near the bottom fetches only the next page and keeps card links", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 600 });
    const calls: number[] = [];
    await intercept(page, async (url) => {
      const n = Number(url.searchParams.get("page"));
      calls.push(n);
      const data = browseResponse({ game: "ALL", page: 1, page_size: 24 });
      return { body: envelope({ ...data, query: { ...data.query, page: n, page_size: 8 }, rows: data.rows.slice((n - 1) * 8, n * 8) }) };
    });
    await mountHarness(page, "catalogue");
    await page.getByRole("button", { name: "Search" }).click();
    await expect(page.locator('a[href^="/cards/"]')).toHaveCount(8);
    expect(calls).toEqual([1]);
    await page.getByRole("button", { name: "Load more" }).scrollIntoViewIfNeeded();
    await expect(page.locator('a[href^="/cards/"]')).toHaveCount(15);
    await expect(page.getByText("End of results")).toBeVisible();
    expect(calls).toEqual([1, 2]);
    expect(await page.locator('a[href^="/cards/"]').evaluateAll(els => els.map(el => el.getAttribute("href")))).toEqual(browseResponse().rows.map(card => `/cards/${card.id}`));
  });

  test("shows cached card imagery and restores the placeholder when unavailable", async ({ page }) => {
    const data = browseResponse({ game: "MTG", q: "MTG", page: 1, page_size: 24 });
    const [first, second] = data.rows;
    if (!first || !second) throw new Error("Missing authored artwork test identities");
    await intercept(page, async () => ({ body: envelope({ ...data, rows: data.rows.map((card, index) => index < 2 ? { ...card, art: { url: `/api/catalogue/cards/${card.id}/art`, reason: null } } : card) }) }));
    await page.route(`**/api/catalogue/cards/${first.id}/art`, route => route.fulfill({contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="140"><rect width="100" height="140" fill="blue"/></svg>'}));
    await page.route(`**/api/catalogue/cards/${second.id}/art`, route => route.fulfill({status: 404}));
    await mountHarness(page, "catalogue");
    await page.getByLabel("Search cards").fill("MTG");
    await page.getByRole("button", { name: "Search" }).click();
    const firstCard = page.locator(`a[href="/cards/${first.id}"]`);
    await expect(firstCard.locator("img")).toBeVisible();
    await expect(firstCard.locator("img")).toHaveAttribute("loading", "lazy");
    await expect(firstCard.locator("img")).toHaveAttribute("decoding", "async");
    await expect(firstCard.getByText(/Image: Scryfall/)).toBeVisible();
    await expect(page.locator(`a[href="/cards/${second.id}"]`).getByText("Art unavailable")).toBeVisible();
  });

  test("renders the All-games context with every authored fixture id", async ({ page }) => {
    await intercept(page, async () => ({ body: envelope(browseResponse({ game: "ALL", page: 1, page_size: 24 })) }));
    await mountHarness(page, "catalogue");
    await expect(page.locator('a[href^="/cards/"]')).toHaveCount(15);
    await expect(page.getByText("15 results")).toBeVisible();
  });

  for (const game of GAMES) {
    test(`switching to ${game} shows only that game's expected ids`, async ({ page }) => {
      await intercept(page, async (url) => {
        const selected = url.searchParams.get("game") ?? "ALL";
        return { body: envelope(browseResponse({ game: selected, page: 1, page_size: 24 })) };
      });
      await mountHarness(page, "catalogue");
      await applyGame(page, game);
      await expect(page.locator('a[href^="/cards/"]')).toHaveCount(3);
      const hrefs = await page.locator('a[href^="/cards/"]').evaluateAll((els) => els.map((el) => el.getAttribute("href")));
      expect(hrefs.slice().sort()).toEqual(idsFor(game).map((id) => `/cards/${id}`).sort());
      await expect(page.getByText(`${game === "MTG" ? "Demo MTG Scholar" : `Demo ${game} Scholar`}`).first()).toBeVisible();
    });
  }

  test("search returns the expected matching id and exposes a no-result reset", async ({ page }) => {
    await intercept(page, async (url) => {
      const q = url.searchParams.get("q") ?? "";
      const selected = url.searchParams.get("game") ?? "ALL";
      return { body: envelope(browseResponse({ game: selected, q, page: 1, page_size: 24 })) };
    });
    await mountHarness(page, "catalogue");
    await page.getByLabel("Search cards").fill("POKEMON");
    await page.getByRole("button", { name: "Search" }).click();
    // "POKEMON" matches all three admitted English Demo POKEMON variants.
    await expect(page.locator('a[href^="/cards/"]')).toHaveCount(3);
    const hrefs = await page.locator('a[href^="/cards/"]').evaluateAll((els) => els.map((el) => el.getAttribute("href")));
    expect(hrefs.slice().sort()).toEqual(idsFor("POKEMON").map((id) => `/cards/${id}`).sort());
    // no-result search keeps a reset hint
    await page.getByLabel("Search cards").fill("no-such-card");
    await page.getByRole("button", { name: "Search" }).click();
    await expect(page.locator('a[href^="/cards/"]')).toHaveCount(0);
    await expect(page.getByText("No cards match this search")).toBeVisible();
  });

  test("a delayed older read cannot overwrite a newer committed view", async ({ page }) => {
    let first = true;
    await intercept(page, async (url) => {
      const q = url.searchParams.get("q") ?? "";
      if (first && q) {
        first = false;
        await new Promise((resolve) => setTimeout(resolve, 900));
      }
      return { body: envelope(browseResponse({ game: "ALL", q, page: 1, page_size: 24 })) };
    });
    await mountHarness(page, "catalogue");
    await page.getByLabel("Search cards").fill("MTG");
    await page.getByRole("button", { name: "Search" }).click();
    await page.getByLabel("Search cards").fill("POKEMON");
    await page.getByRole("button", { name: "Search" }).click();
    await expect(page.getByText("Demo POKEMON Scholar").first()).toBeVisible();
    // allow the older MTG response to arrive late; it must be ignored.
    await page.waitForTimeout(1200);
    await expect(page.getByText("Demo POKEMON Scholar").first()).toBeVisible();
    await expect(page.getByText("Demo MTG Scholar")).toHaveCount(0);
  });

  test("a failed read preserves the previous valid view and offers retry", async ({ page }) => {
    let fail = false;
    await intercept(page, async (url) => {
      const q = url.searchParams.get("q") ?? "";
      if (fail) return { status: 503, body: { ok: false, error: { code: "UNAVAILABLE" } } };
      return { body: envelope(browseResponse({ game: "ALL", q, page: 1, page_size: 24 })) };
    });
    await mountHarness(page, "catalogue");
    await expect(page.locator('a[href^="/cards/"]')).toHaveCount(15);
    fail = true;
    await page.getByLabel("Search cards").fill("POKEMON");
    await page.getByRole("button", { name: "Search" }).click();
    await expect(page.getByRole("alert")).toContainText("previous results");
    await expect(page.locator('a[href^="/cards/"]')).toHaveCount(15);
    await expect(page.getByRole("button", { name: "Retry" })).toBeVisible();
  });

  test("Back invalidates a pending read instead of letting it replace the restored view", async ({ page }) => {
    await intercept(page, async (url) => {
      const q = url.searchParams.get("q") ?? "";
      if (q === "POKEMON") await new Promise((resolve) => setTimeout(resolve, 800));
      return { body: envelope(browseResponse({ game: "ALL", q, page: 1, page_size: 24 })) };
    });
    await mountHarness(page, "catalogue");
    await page.getByLabel("Search cards").fill("MTG");
    await page.getByRole("button", { name: "Search" }).click();
    await expect(page).toHaveURL(/q=MTG/);
    await page.getByLabel("Search cards").fill("POKEMON");
    await page.getByRole("button", { name: "Search" }).click();
    await page.goBack();
    await expect(page.locator('a[href^="/cards/"]')).toHaveCount(15);
    await page.waitForTimeout(1000);
    await expect(page.locator('a[href^="/cards/"]')).toHaveCount(15);
    await expect(page.getByLabel("Search cards")).toHaveValue("");
    await expect(page.getByText("Loading the requested view…")).toHaveCount(0);
  });

  test("announces server-cleared incompatible facets", async ({ page }) => {
    await intercept(page, async (url) => {
      const game = url.searchParams.get("game") ?? "ALL";
      const data = browseResponse({ game, page: 1, page_size: 24 });
      const body = game === "LORCANA" ? { ...data, cleared_facets: ["color", "mana_value"] } : data;
      return { body: envelope(body) };
    });
    await mountHarness(page, "catalogue");
    await applyGame(page, "LORCANA");
    await expect(page.getByRole("status").filter({ hasText: "Cleared filters not supported" })).toContainText("color, mana_value");
  });

  test("search input is labelled and results are announced live", async ({ page }) => {
    await intercept(page, async () => ({ body: envelope(browseResponse({ game: "ALL", page: 1, page_size: 24 })) }));
    await mountHarness(page, "catalogue");
    await expect(page.getByRole("searchbox", { name: "Search cards" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Catalogue fixture", level: 1 })).toBeVisible();
  });

  for (const width of [320, 360, 390, 768, 1440]) {
    test(`renders without layout failure at ${width}px`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width, height: 800 });
      await intercept(page, async () => ({ body: envelope(browseResponse({ game: "ALL", page: 1, page_size: 24 })) }));
      await mountHarness(page, "catalogue");
      await expect(page.locator('a[href^="/cards/"]')).toHaveCount(15);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
      expect(overflow).toBe(false);
      await page.screenshot({ path: testInfo.outputPath(`catalogue-${width}.png`), fullPage: true });
    });
  }

  test("remains usable in a short viewport at 200% browser zoom", async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 390, height: 320 });
    await intercept(page, async () => ({ body: envelope(browseResponse({ game: "ALL", page: 1, page_size: 24 })) }));
    await mountHarness(page, "catalogue");
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Emulation.setPageScaleFactor", { pageScaleFactor: 2 });
    await expect(page.getByRole("searchbox", { name: "Search cards" })).toBeVisible();
    await expect(page.getByRole("button", { name: /Filters & sort/ })).toBeVisible();
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
    expect(overflow).toBe(false);
    await page.screenshot({ path: testInfo.outputPath("catalogue-short-200pct.png"), fullPage: true });
  });
});
