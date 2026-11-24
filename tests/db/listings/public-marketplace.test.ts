import { randomUUID } from "node:crypto";
import { expect, test, vi } from "vitest";
import { MarketplaceReader } from "../../../src/server/listings/public";
import { listingsFixture } from "./fixture";
import { seed } from "../schema/fixtures";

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

test("public marketplace keeps the filtered total beyond the final page and reports zero for no matches", async () => {
  const f = await listingsFixture({ seed: async (c, ids) => {
    await c.query('INSERT INTO "UserProfile"(user_id,display_name) VALUES ($1,$2)', [ids.seller, "Seller"]);
  } });
  try {
    await f.db.c.query(`GRANT SELECT ON "UserProfile","Review","Reference" TO "${f.role}"`);
    for (const version of [0, 1]) await f.service.create({
      variant_id: f.ids.variant, condition: "NM", quantity: 1, unit_price_cents: "150",
      expected_stock_version: version, idempotency_key: randomUUID(),
    });
    const reader = new MarketplaceReader(f.runtime);
    const first = await reader.browse({ game: "MTG", q: "fixture", sort: "price", page: 1, page_size: 1 });
    const second = await reader.browse({ game: "MTG", q: "fixture", sort: "price", page: 2, page_size: 1 });
    const beyond = await reader.browse({ game: "MTG", q: "fixture", sort: "price", page: 3, page_size: 1 });
    const empty = await reader.browse({ game: "MTG", q: "no such card", sort: "price", page: 1, page_size: 1 });
    expect([first.rows[0]!.listing_id, second.rows[0]!.listing_id]).toEqual(
      [first.rows[0]!.listing_id, second.rows[0]!.listing_id].sort(),
    );
    expect([first.total, second.total, beyond.total]).toEqual([2, 2, 2]);
    expect(beyond.rows).toEqual([]);
    expect(empty).toMatchObject({ rows: [], total: 0 });
  } finally { await f.close(); }
});

test("public marketplace filters every supported game and preserves missing reference prices as null", async () => {
  const f = await listingsFixture({ seed: async (c, ids) => {
    await c.query('INSERT INTO "UserProfile"(user_id,display_name) VALUES($1,$2)', [ids.seller, "Five-game seller"]);
    await c.query('UPDATE "Card" SET name=$1 WHERE id=$2', ["Tracked-MTG", ids.card]);
    await c.query('UPDATE "Listing" SET quantity=1 WHERE id=$1', [ids.listing]);
    for (const game of ["POKEMON", "GA", "RIFTBOUND", "LORCANA"] as const) {
      const next = await seed(c, { seller: ids.seller, principal: ids.principal, name: `Tracked-${game}` });
      await c.query('UPDATE "Card" SET game_code=$1 WHERE id=$2', [game, next.card]);
      await c.query('UPDATE "Listing" SET quantity=1 WHERE id=$1', [next.listing]);
    }
  } });
  try {
    await f.db.c.query(`GRANT SELECT ON "UserProfile","Review","Reference" TO "${f.role}"`);
    const reader = new MarketplaceReader(f.runtime);
    expect((await reader.browse({ game: "ALL", q: "Tracked-", page: 1, page_size: 100 })).total).toBe(5);
    for (const game of ["MTG", "POKEMON", "GA", "RIFTBOUND", "LORCANA"] as const) {
      const page = await reader.browse({ game, q: "Tracked-", sort: "name", page: 1, page_size: 100 });
      expect(page).toMatchObject({ total: 1, rows: [{ game, name: `Tracked-${game}`, reference: null }] });
      expect(await reader.browse({ game, q: "DOES-NOT-MATCH" })).toMatchObject({ total: 0, rows: [] });
    }
  } finally { await f.close(); }
});
