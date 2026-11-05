import { randomUUID } from "node:crypto";
import { expect, test, vi } from "vitest";
import { MarketplaceReader } from "../../../src/server/listings/public";
import { listingsFixture } from "./fixture";

vi.mock("server-only", () => ({}));

test("public marketplace exposes only ACTIVE listing, opaque photos, safe identity and aggregate seller trust", async () => {
  const f = await listingsFixture({ seed: async (c, ids) => {
    await c.query('INSERT INTO "UserProfile"(user_id,display_name) VALUES ($1,$2)', [ids.seller, "Seller"]);
  } });
  try {
    await f.db.c.query(`GRANT SELECT ON "UserProfile","Review","Reference" TO "${f.role}"`);
    const created = await f.service.create({
      variant_id: f.ids.variant, condition: "NM", quantity: 1, unit_price_cents: "150",
      location: "binder", note: "public note", expected_stock_version: 0, idempotency_key: randomUUID(),
    });
    const reader = new MarketplaceReader(f.runtime);
    const page = await reader.browse({ game: "MTG", q: "fixture", sort: "price", page: 1, page_size: 24 });
    expect(page.total).toBe(1);
    expect(page.rows[0]).toMatchObject({
      listing_id: created.current.listing_id, quantity: 1,
      unit_price: { amount_cents: "150", currency: "USD" },
      seller: { seller_id: f.ids.seller, display_name: "Seller", verified: true, completed_review_count: 0, completed_rating_sum: 0, reference_count: 0 },
    });
    const serialized = JSON.stringify(page);
    for (const forbidden of ["email", "google_sub", "object_key", "token", "unit_cost", "lot", "contact", "message"]) expect(serialized).not.toContain(forbidden);
    expect(await reader.read(created.current.listing_id)).toEqual(page.rows[0]);
    await f.service.close({ listing_id: created.current.listing_id, expected_version: 0, idempotency_key: randomUUID() });
    await expect(reader.read(created.current.listing_id)).rejects.toThrow("NOT_FOUND");
  } finally { await f.close(); }
});
