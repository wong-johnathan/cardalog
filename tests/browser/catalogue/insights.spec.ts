import { expect, test } from "@playwright/test";
import { mountHarness } from "./harness";

test.describe("insights components", () => {
  test("movers table ranks USD deltas and discloses exclusions with an accessible caption", async ({ page }) => {
    await mountHarness(page, "insights");
    const table = page.getByRole("table").first();
    await expect(table.getByRole("columnheader", { name: "Card" })).toBeVisible();
    await expect(table.getByRole("columnheader", { name: "Change (%)" })).toBeVisible();
    await expect(table.locator("tbody tr")).toHaveCount(2);
    await expect(page.getByText("Demo MTG Scholar").first()).toBeVisible();
    await expect(page.getByText("+50.00%")).toBeVisible();
    await expect(page.getByText("-10.00%")).toBeVisible();
    await expect(page.getByText("Excluded 1 variant")).toBeVisible();
    await page.getByText("Excluded 1 variant").click();
    await expect(page.getByText("Baseline is zero — percentage undefined")).toBeVisible();
  });

  test("set completion shows the public denominator and never owner cost or valuation", async ({ page }) => {
    await page.route("**/api/catalogue/sets/*/owner-completion**", async (route) => {
      await route.fulfill({ status: 401, contentType: "application/json", json: { ok: false, error: { code: "UNAUTHORIZED" } } });
    });
    await mountHarness(page, "insights");
    await expect(page.getByText("1 public target", { exact: true })).toBeVisible();
    await expect(page.getByText(/Holdings not requested/)).toBeVisible();
    await expect(page.getByText(/0\/2|owned targets/)).toHaveCount(0);
    await expect(page.getByText("promos excluded")).toBeVisible();
    await expect(page.getByText("Unpriced", { exact: true })).toHaveCount(0);
    await expect(page.getByText(/unit cost/i)).toHaveCount(0);
    await expect(page.getByText(/Known missing subtotal/)).toHaveCount(0);
    await expect(page.getByText("Sign in to see your private completion.")).toBeVisible();
  });

  test("owner completion is loaded separately and renders authenticated counts", async ({ page }) => {
    await page.route("**/api/catalogue/sets/*/owner-completion**", async (route) => {
      expect(route.request().url()).toContain("mode=PRINTINGS");
      expect(route.request().url()).toContain("include_promos=false");
      await route.fulfill({
        contentType: "application/json",
        headers: { "Cache-Control": "private, no-store", "X-Robots-Tag": "noindex, nofollow", Vary: "Cookie" },
        json: { ok: true, data: {
          identity: "MTG:DEMO-MTG", denominator: 2, owned_eligible_variants: 2,
          owned_targets: 1, missing_count: 1,
          missing_estimate: { amount_cents: "100", currency: "USD" },
          known_missing_subtotal: { amount_cents: "100", currency: "USD" },
          missing_price_targets: 0, reason: null, estimate_reason: null,
          scope: { mode: "PRINTINGS", include_promos: false, language: "en", ownership: "SESSION_OWNER_REMAINING_COPIES", estimate_policy: "LOWEST_ELIGIBLE_CURRENT_REFERENCE_PER_MISSING_TARGET", reference_source: "SYNTHETIC:v1", reference_scope: "FINISH", reference_policy: "USD_SNAPSHOT_CURRENT_WITHIN_24H", realizable_sale_value: false },
          mode: "fixture", notice: "Authored synthetic catalogue fixture; not provider data.", production_coverage: "UNMEASURED",
        } },
      });
    });
    await mountHarness(page, "insights");
    const owner = page.getByRole("region", { name: "Your private completion" });
    await expect(owner.getByText("1 of 2 targets owned")).toBeVisible();
    await expect(owner.getByText("2 eligible variants owned")).toBeVisible();
    await expect(owner.getByText("Estimated missing references: $1.00")).toBeVisible();
    await expect(owner).toContainText("private");
  });

  test("owner completion never turns an unavailable estimate into zero", async ({ page }) => {
    await page.route("**/api/catalogue/sets/*/owner-completion**", async (route) => {
      await route.fulfill({ contentType: "application/json", json: { ok: true, data: {
        identity: "MTG:DEMO-MTG", denominator: 3, owned_eligible_variants: 0, owned_targets: 0,
        missing_count: 3, missing_estimate: null,
        known_missing_subtotal: { amount_cents: "100", currency: "USD" }, missing_price_targets: 2,
        reason: null, estimate_reason: "MISSING_CURRENT_REFERENCE",
        scope: { mode: "PRINTINGS", include_promos: false, language: "en", ownership: "SESSION_OWNER_REMAINING_COPIES", estimate_policy: "LOWEST_ELIGIBLE_CURRENT_REFERENCE_PER_MISSING_TARGET", reference_source: "SYNTHETIC:v1", reference_scope: "FINISH", reference_policy: "USD_SNAPSHOT_CURRENT_WITHIN_24H", realizable_sale_value: false },
        mode: "fixture", notice: "Authored synthetic catalogue fixture; not provider data.", production_coverage: "UNMEASURED",
      } } });
    });
    await mountHarness(page, "insights");
    const owner = page.getByRole("region", { name: "Your private completion" });
    await expect(owner.getByText("Estimated missing references: unavailable")).toBeVisible();
    await expect(owner).toContainText("2 missing targets have no current eligible USD reference");
    await expect(owner).toContainText("Known priced portion: $1.00");
    await expect(owner).not.toContainText("Estimated missing references: $0.00");
  });

  test("price history table is accessible, the chart is labelled, and gaps are explicit", async ({ page }) => {
    await mountHarness(page, "insights");
    await expect(page.getByRole("img", { name: "USD reference price history chart" })).toBeVisible();
    const table = page.locator("table").filter({ hasText: "Day (UTC)" });
    await expect(table.getByRole("columnheader", { name: "USD value" })).toBeVisible();
    await expect(table.getByRole("columnheader", { name: "As of" })).toBeVisible();
    await expect(page.getByText("No observation this day")).toBeVisible();
    await expect(page.getByText("Non-USD quote excluded")).toBeVisible();
  });

  test("analysis is simulated-only, always disclaimed, and renders text escaped", async ({ page }) => {
    await page.route("**/api/analysis", async (route) => {
      await route.fulfill({
        contentType: "application/json",
        json: {
          ok: true,
          data: {
            mode: "simulated",
            disclaimer: "Simulated AI analysis — demo fixture, not live-generated.",
            state: "success",
            label: "Simulated success (demo fixture)",
            result: { fixture_id: "demo-mtg", revision: "1", simulated_at: "2026-01-01T00:00:00Z", text: "Authored demo insight about <b>Demo MTG Scholar</b>." },
            previous_success: null,
            error: null,
          },
        },
      });
    });
    await mountHarness(page, "insights");
    await expect(page.getByText("Simulated AI analysis — demo fixture, not live-generated.")).toBeVisible();
    await page.getByRole("button", { name: "Run simulated analysis" }).click();
    await expect(page.getByText("Simulated success (demo fixture)")).toBeVisible();
    await expect(page.locator("b").filter({ hasText: "Demo MTG Scholar" })).toHaveCount(0);
    await expect(page.getByText("Fixture timestamp: 2026-01-01T00:00:00Z")).toBeVisible();
  });

  test("analysis failure discloses the failure without fabricating text", async ({ page }) => {
    await page.route("**/api/analysis", async (route) => {
      await route.fulfill({ contentType: "application/json", status: 503, json: { ok: false, error: { code: "UNAVAILABLE" } } });
    });
    await mountHarness(page, "insights");
    await page.getByRole("button", { name: "Run simulated analysis" }).click();
    await expect(page.getByText("Simulated failure — retry demo")).toBeVisible();
    await expect(page.getByText(/No fabricated text is shown/)).toBeVisible();
  });
});
