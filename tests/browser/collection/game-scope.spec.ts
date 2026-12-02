import { expect, test } from "@playwright/test";
import { componentFixture } from "./fixture";

const selectedVariant = "20000000-0000-4000-8000-000000000001";
const ownedLorcana = "20000000-0000-4000-8000-000000000002";

test("a game workspace scopes valuation and lot requests, preserves scope on card links, and does not expose mismatched lots", async ({ page }) => {
  await page.route("**/api/collection/valuation?game=LORCANA", route => route.fulfill({
    json: { ok: true, data: { status: "UNAVAILABLE", current_value: null, stale_value: null, total_quantity: 3, priced_quantity: 0, unvalued_quantity: 3, stale_quantity: 0, references: [{ variant_id: ownedLorcana, reference: null }] } },
  }));
  const lotRequest = page.waitForRequest(request => request.url().includes("/api/collection/lots?"));
  await page.route(`**/api/collection/lots?variant_id=${selectedVariant}&game=LORCANA`, route =>
    route.fulfill({ status: 404, json: { ok: false, error: { code: "NOT_FOUND" } } }),
  );
  await componentFixture(page, "tests/browser/collection/game-scope-harness.tsx", "/__collection_game_scope");
  expect(new URL((await lotRequest).url()).searchParams.get("game")).toBe("LORCANA");
  const gameNav = page.getByRole("navigation", { name: "Collection game" });
  await expect(gameNav.getByRole("link", { name: /lorcana/i })).toHaveAttribute("aria-current", "page");
  await expect(gameNav.getByRole("link", { name: /pokémon|pokemon/i })).toHaveAttribute("href", "/collection?game=POKEMON");
  await expect(gameNav.getByRole("link", { name: "All games" })).toHaveAttribute("href", "/collection");
  await expect(page.getByRole("link", { name: new RegExp(ownedLorcana) })).toHaveAttribute("href", `/collection?game=LORCANA&variant_id=${ownedLorcana}`);
  await expect(page.getByRole("alert")).toContainText("does not belong to the selected game");
  await expect(page.getByRole("form", { name: "Add copies" })).toHaveCount(0);
});
