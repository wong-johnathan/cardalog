import { describe, expect, test, vi } from "vitest";
import { listingsFixture } from "./fixture";

vi.mock("server-only", () => ({}));

describe("B5 listings service (LISTING recipe)", () => {
  test("create commits under availability and reads back exact counts", async () => {
    const f = await listingsFixture();
    try {
      const created = await f.service.create({
        variant_id: f.ids.variant, condition: "NM", quantity: 3, unit_price_cents: "150",
        location: "Tampines", note: "near mint", expected_stock_version: 0, idempotency_key: "create-1",
      });
      expect(created.accepted.outcome).toBe("ACCEPTED");
      const listing = created.current;
      expect(listing.variant_id).toBe(f.ids.variant);
      expect(listing.quantity).toBe(3);
      expect(listing.unit_price).toEqual({ amount_cents: "150", currency: "USD" });
      expect(listing.status).toBe("ACTIVE");
      // Seed: owned 5, reserved 2; offered was 0 -> after create offered 3, available 0.
      expect(listing.owned).toBe(5);
      expect(listing.reserved).toBe(2);
      expect(listing.offered).toBe(3);
      expect(listing.available).toBe(0);

      const read = await f.service.readSeller(listing.listing_id);
      expect(read.listing_id).toBe(listing.listing_id);
      expect(read.quantity).toBe(3);
    } finally { await f.close(); }
  });

  test("rejects quantity above available with zero writes", async () => {
    const f = await listingsFixture();
    try {
      await expect(f.service.create({
        variant_id: f.ids.variant, condition: "NM", quantity: 4, unit_price_cents: "150",
        expected_stock_version: 0, idempotency_key: "over",
      })).rejects.toThrow("STOCK_PROTECTED");
      // offered unchanged (only the zero-quantity seed listing).
      const read = await f.service.readSeller(f.ids.listing);
      expect(read.offered).toBe(0);
    } finally { await f.close(); }
  });

  test("rejects a stale stock version (CAS)", async () => {
    const f = await listingsFixture();
    try {
      await expect(f.service.create({
        variant_id: f.ids.variant, condition: "NM", quantity: 1, unit_price_cents: "150",
        expected_stock_version: 5, idempotency_key: "stale",
      })).rejects.toThrow("PREVIEW_STALE");
    } finally { await f.close(); }
  });

  test("idempotent retry returns the same receipt without a duplicate", async () => {
    const f = await listingsFixture();
    try {
      const input = { variant_id: f.ids.variant, condition: "NM", quantity: 2, unit_price_cents: "120", expected_stock_version: 0, idempotency_key: "same-key" } as const;
      const first = await f.service.create(input);
      const second = await f.service.create(input);
      expect(second.receipt_id).toBe(first.receipt_id);
      const ids = await f.db.c.query('SELECT count(*)::int n FROM "Listing" WHERE seller_id=$1 AND variant_id=$2 AND quantity=2', [f.ids.seller, f.ids.variant]);
      expect(ids.rows[0].n).toBe(1);
    } finally { await f.close(); }
  });

  test("edit bumps version and rechecks availability on increase", async () => {
    const f = await listingsFixture();
    try {
      const created = await f.service.create({
        variant_id: f.ids.variant, condition: "NM", quantity: 1, unit_price_cents: "150",
        expected_stock_version: 0, idempotency_key: "edit-base",
      });
      const edited = await f.service.edit({
        listing_id: created.current.listing_id, quantity: 3, unit_price_cents: "180", location: "Orchard",
        note: null, expected_version: 0, idempotency_key: "edit-1",
      });
      expect(edited.current.version).toBe(1);
      expect(edited.current.quantity).toBe(3);
      expect(edited.current.unit_price).toEqual({ amount_cents: "180", currency: "USD" });
      // Increase beyond available (owned 5 - reserved 2 = 3 max).
      await expect(f.service.edit({
        listing_id: created.current.listing_id, quantity: 4, unit_price_cents: "180",
        expected_version: 1, idempotency_key: "edit-over",
      })).rejects.toThrow("STOCK_PROTECTED");
    } finally { await f.close(); }
  });

  test("close sets CLOSED and releases offer", async () => {
    const f = await listingsFixture();
    try {
      const created = await f.service.create({
        variant_id: f.ids.variant, condition: "NM", quantity: 2, unit_price_cents: "150",
        expected_stock_version: 0, idempotency_key: "close-base",
      });
      const closed = await f.service.close({ listing_id: created.current.listing_id, expected_version: 0, idempotency_key: "close-1" });
      expect(closed.current.status).toBe("CLOSED");
      expect(closed.current.quantity).toBe(0);
    } finally { await f.close(); }
  });

  test("buyer cannot edit or read the seller's listing (owner boundary)", async () => {
    const f = await listingsFixture();
    try {
      const created = await f.service.create({
        variant_id: f.ids.variant, condition: "NM", quantity: 1, unit_price_cents: "150",
        expected_stock_version: 0, idempotency_key: "owner-boundary",
      });
      await expect(f.buyerService.edit({
        listing_id: created.current.listing_id, quantity: 1, unit_price_cents: "1",
        expected_version: 0, idempotency_key: "steal",
      })).rejects.toThrow("NOT_FOUND");
      await expect(f.buyerService.readSeller(created.current.listing_id)).rejects.toThrow("NOT_FOUND");
    } finally { await f.close(); }
  });

  test("public projection exposes no owner cost/lot/finance fields", async () => {
    const f = await listingsFixture();
    try {
      const created = await f.service.create({
        variant_id: f.ids.variant, condition: "NM", quantity: 1, unit_price_cents: "150",
        expected_stock_version: 0, idempotency_key: "privacy",
      });
      const pub = await f.service.readPublic(created.current.listing_id);
      expect(pub).not.toHaveProperty("owned");
      expect(pub).not.toHaveProperty("reserved");
      expect(pub).not.toHaveProperty("offered");
      expect(pub).not.toHaveProperty("available");
      expect(pub).not.toHaveProperty("unit_cost");
      expect(pub.unit_price).toEqual({ amount_cents: "150", currency: "USD" });
    } finally { await f.close(); }
  });
});
