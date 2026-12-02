import { test, expect } from "@playwright/test";
import { ACTIVE_GAME_CODES, GAME_REGISTRY } from "../../../src/games";

test("home and game workspaces provide reloadable links with the correct scope", async ({ page }) => {
  await page.goto("/");
  const gameNav = page.getByRole("navigation", { name: "Game workspaces" });
  await expect(gameNav.getByRole("link")).toHaveCount(5);
  const homes = page.locator("main .workspace-card");
  await expect(homes).toHaveCount(4);
  for (const code of ACTIVE_GAME_CODES) {
    const game = GAME_REGISTRY[code];
    await page.goto(`/games/${game.slug}`);
    await expect(page.getByRole("heading", { level: 1, name: game.label })).toBeVisible();
    await expect(gameNav.getByRole("link", { name: game.label, exact: true })).toHaveAttribute("aria-current", "page");
    const links = page.locator("main .workspace-card");
    await expect(links).toHaveCount(5);
    for (const section of ["/catalogue", "/sets", "/prices/movers", "/collection", "/marketplace"]) {
      await expect(page.locator(`main .workspace-card[href="${section}?game=${code}"]`)).toHaveCount(1);
    }
    await expect(page.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "Collection" })).toHaveAttribute("href", `/collection?game=${code}`);
  }
});

test("the selected game survives catalogue tab navigation and a price window submission", async ({ page }) => {
  await page.goto("/catalogue?game=RIFTBOUND");
  const tabs = page.getByRole("navigation", { name: "Catalogue sections" });
  await expect(tabs.getByRole("link", { name: "Sets", exact: true })).toHaveAttribute("href", "/sets?game=RIFTBOUND");
  await tabs.getByRole("link", { name: "Price movers", exact: true }).click();
  await expect(page).toHaveURL(/\/prices\/movers\?game=RIFTBOUND$/);
  await page.getByRole("button", { name: "Update window" }).click();
  await expect(page).toHaveURL(/\bgame=RIFTBOUND\b/);
  await expect(tabs.getByRole("link", { name: "Cards", exact: true })).toHaveAttribute("href", "/catalogue?game=RIFTBOUND");
  await page.reload();
  await expect(page.getByRole("navigation", { name: "Game workspaces" }).getByRole("link", { name: "Riftbound" })).toHaveAttribute("aria-current", "page");
});

test("unknown workspace slugs are not silently promoted to the all-games view", async ({ page }) => {
  const response = await page.goto("/games/unknown");
  expect(response?.status()).toBe(404);
});

test("collection game tabs keep the primary and workspace navigation in the same scope", async ({ page }) => {
  const reads: string[] = [];
  await page.route("**/api/auth/session", route => route.fulfill({json: {ok: true, data: {authenticated: true, user: {
    id: "10000000-0000-4000-8000-000000000001", display_name: "Synthetic collector",
    operator: false, email_verified: true, has_password: true, google_linked: false,
  }}}}));
  await page.route("**/api/collection/valuation?*", route => {
    reads.push(new URL(route.request().url()).searchParams.get("game") ?? "ALL");
    return route.fulfill({json: {ok: true, data: {status: "EMPTY", current_value: null, stale_value: null,
      total_quantity: 0, priced_quantity: 0, stale_quantity: 0, unvalued_quantity: 0, references: [],
    }}});
  });
  await page.goto("/collection?game=LORCANA");
  const collectionTabs = page.getByRole("navigation", { name: "Collection game" });
  const workspaceNav = page.getByRole("navigation", { name: "Game workspaces" });
  await expect(collectionTabs.getByRole("link", { name: GAME_REGISTRY.LORCANA.label })).toHaveAttribute("aria-current", "page");
  await expect(workspaceNav.getByRole("link", { name: GAME_REGISTRY.LORCANA.label })).toHaveAttribute("aria-current", "page");
  await expect.poll(() => reads.includes("LORCANA")).toBe(true);
  await collectionTabs.getByRole("link", { name: GAME_REGISTRY.POKEMON.label }).click();
  await expect(page).toHaveURL(/\/collection\?game=POKEMON$/);
  await expect(collectionTabs.getByRole("link", { name: GAME_REGISTRY.POKEMON.label })).toHaveAttribute("aria-current", "page");
  await expect(workspaceNav.getByRole("link", { name: GAME_REGISTRY.POKEMON.label })).toHaveAttribute("aria-current", "page");
  await expect(page.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "Catalogue" })).toHaveAttribute("href", "/catalogue?game=POKEMON");
  await expect.poll(() => reads.includes("POKEMON")).toBe(true);
});
