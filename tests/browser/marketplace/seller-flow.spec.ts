import { expect, test, type Page } from "@playwright/test";
import { ListingCreateRequestSchema, type SellerListing } from "../../../src/contracts/listings";

const owner = "10000000-0000-4000-8000-000000000001";
const pokemonVariant = "20000000-0000-4000-8000-000000000001";
const mtgVariant = "20000000-0000-4000-8000-000000000002";
const listingId = "30000000-0000-4000-8000-000000000001";
const createdId = "30000000-0000-4000-8000-000000000002";
const seller = { id: owner, display_name: "Synthetic seller", operator: false, email_verified: true, has_password: true, google_linked: false };
const success = (data: unknown) => ({ ok: true, data });

async function signIn(page: Page, verified = true) {
  await page.route("**/api/auth/session", route => route.fulfill({ json: success({
    authenticated: true, user: { ...seller, email_verified: verified },
  }) }));
}

test("verified seller reads only scoped listings and stock, then creates a listing with exact decimal USD and stock version", async ({ page }) => {
  await signIn(page);
  let listingReads = 0;
  let stockReads = 0;
  let createCount = 0;
  const initial: SellerListing = {
    listing_id: listingId, seller_id: owner, variant_id: pokemonVariant, condition: "NM",
    quantity: 1, unit_price: { amount_cents: "850", currency: "USD" },
    location: null, note: null, status: "ACTIVE", version: 1, photos: [],
    owned: 5, reserved: 0, offered: 1, available: 3,
  };
  let rows: SellerListing[] = [initial];
  await page.route(/\/api\/listings(?:\?.*)?$/, async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (request.method() === "GET") {
      listingReads++;
      expect([...url.searchParams.entries()]).toEqual([["game", "POKEMON"]]);
      return route.fulfill({ json: success(rows) });
    }
    expect(request.method()).toBe("POST");
    expect(url.search).toBe("");
    const data = ListingCreateRequestSchema.parse(request.postDataJSON());
    expect(data.idempotency_key).toMatch(/^[0-9a-f-]{36}$/);
    expect(data).toEqual({
      variant_id: pokemonVariant, condition: "LP", quantity: 2, unit_price_cents: "1230",
      location: "Synthetic location", note: "Synthetic listing note", expected_stock_version: 17,
      idempotency_key: data.idempotency_key,
    });
    createCount++;
    const created: SellerListing = { ...initial,
      listing_id: createdId, condition: data.condition, quantity: data.quantity,
      unit_price: { amount_cents: data.unit_price_cents, currency: "USD" },
      location: data.location ?? null, note: data.note ?? null,
      offered: 3, available: 1,
    };
    rows = [initial, created];
    return route.fulfill({ json: success(created) });
  });
  await page.route(/\/api\/collection\/lots\?.*$/, route => {
    const request = route.request();
    stockReads++;
    expect(request.method()).toBe("GET");
    expect([...new URL(request.url()).searchParams.entries()]).toEqual([["variant_id", pokemonVariant], ["game", "POKEMON"]]);
    return route.fulfill({ json: success({ stock_version: createCount ? 18 : 17, owned: 5, keep: 1, offered: createCount ? 3 : 1, reserved: 0, lots: [] }) });
  });

  await page.goto(`/marketplace/sell?game=POKEMON&variant_id=${pokemonVariant}`);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(/Pokemon|Pokémon/);
  await expect(page.getByText("$8.50 USD / copy", { exact: false })).toBeVisible();
  await expect(page.getByRole("link", { name: "Choose a card to sell" })).toHaveAttribute("href", "/catalogue?game=POKEMON");
  await page.getByLabel("Condition", { exact: true }).selectOption("LP");
  await page.getByLabel("Quantity", { exact: true }).fill("2");
  await page.getByLabel("Asking price per copy (USD)").fill("1.234");
  await page.getByLabel("Location (optional)").fill("Synthetic location");
  await page.getByLabel("Notes (optional)").fill("Synthetic listing note");
  await page.getByRole("button", { name: "Create listing", exact: true }).click();
  await expect(page.getByText("Enter a valid condition, positive quantity and USD asking price.")).toBeVisible();
  expect(createCount).toBe(0);
  await page.getByLabel("Asking price per copy (USD)").fill("12.30");
  await page.getByRole("button", { name: "Create listing", exact: true }).click();
  await expect(page.getByText("Listing created.", { exact: true })).toBeVisible();
  await expect(page.getByText("$12.30 USD / copy", { exact: false })).toBeVisible();
  expect(createCount).toBe(1);
  expect(listingReads).toBeGreaterThanOrEqual(2);
  expect(stockReads).toBeGreaterThanOrEqual(2);
});

test("stock mismatch and invalid game/variant links never allow a create request", async ({ page }) => {
  await signIn(page);
  let listingReads = 0;
  let stockReads = 0;
  let writes = 0;
  await page.route(/\/api\/listings(?:\?.*)?$/, async route => {
    if (route.request().method() !== "GET") {
      writes++;
      return route.fulfill({ status: 404, json: { ok: false, error: { code: "NOT_FOUND" } } });
    }
    listingReads++;
    expect(new URL(route.request().url()).searchParams.get("game")).toBe("POKEMON");
    return route.fulfill({ json: success([]) });
  });
  await page.route(/\/api\/collection\/lots\?.*$/, route => {
    stockReads++;
    expect([...new URL(route.request().url()).searchParams.entries()]).toEqual([["variant_id", mtgVariant], ["game", "POKEMON"]]);
    return route.fulfill({ status: 404, json: { ok: false, error: { code: "NOT_FOUND" } } });
  });
  await page.goto(`/marketplace/sell?game=POKEMON&variant_id=${mtgVariant}`);
  await expect(page.getByText("This card or its stock is unavailable for the selected game.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Create listing", exact: true })).toHaveCount(0);
  expect(listingReads).toBe(1);
  expect(stockReads).toBe(1);
  expect(writes).toBe(0);

  for (const invalid of [`game=NOTGAME&variant_id=${pokemonVariant}`, "game=POKEMON&variant_id=not-a-uuid", `game=MTG&game=POKEMON&variant_id=${pokemonVariant}`]) {
    await page.goto(`/marketplace/sell?${invalid}`);
    await expect(page.getByText("Invalid game or variant selection.", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Create listing", exact: true })).toHaveCount(0);
  }
  expect(listingReads).toBe(1);
  expect(stockReads).toBe(1);
  expect(writes).toBe(0);
});
