import { describe, expect, test, vi } from "vitest";
import { randomUUID } from "node:crypto";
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

  test("unverified seller cannot create a listing (verified-seller gate, zero writes)", async () => {
    const f = await listingsFixture();
    try {
      await f.db.c.query('ALTER TABLE "User" DISABLE TRIGGER guard_admit');
      await f.db.c.query('UPDATE "User" SET google_sub=NULL WHERE id=$1', [f.ids.seller]);
      await f.db.c.query('ALTER TABLE "User" ENABLE TRIGGER guard_admit');
      await expect(f.service.create({
        variant_id: f.ids.variant, condition: "NM", quantity: 1, unit_price_cents: "150",
        expected_stock_version: 0, idempotency_key: "unverified",
      })).rejects.toMatchObject({ code: "VERIFICATION_REQUIRED" });
      const read = await f.service.readSeller(f.ids.listing);
      expect(read.offered).toBe(0);
    } finally { await f.close(); }
  });

  test("bulk surplus preview caps quantity by the keep target (spare is zero)", async () => {
    const f = await listingsFixture({ seed: async (c, ids) => {
      await c.query('UPDATE "KeepOverride" SET keep=5 WHERE user_id=$1 AND variant_id=$2', [ids.seller, ids.variant]);
    }});
    try {
      // owned=5, keep=5 => spare=0; quantity 3 must not preview READY.
      const preview = await f.service.bulkPreview({
        rows: [{ pricing_mode: "FLAT", variant_id: f.ids.variant, condition: "NM", quantity: 3, unit_price_cents: "150" }],
        expected_stock_versions: { [f.ids.variant]: 0 },
      });
      expect(preview.rows[0]!.status).toBe("UNAVAILABLE");
    } finally { await f.close(); }
  });

  test("bulk preview respects spare+availability: partial surplus caps an over-quantity row", async () => {
    const f = await listingsFixture({ seed: async (c, ids) => {
      await c.query('UPDATE "KeepOverride" SET keep=2 WHERE user_id=$1 AND variant_id=$2', [ids.seller, ids.variant]);
    }});
    try {
      // owned=5, keep=2 => spare=3; reserved=2 => availability=3; quantity 2 fits.
      const preview = await f.service.bulkPreview({
        rows: [
          { pricing_mode: "FLAT", variant_id: f.ids.variant, condition: "NM", quantity: 2, unit_price_cents: "150" },
          { pricing_mode: "FLAT", variant_id: f.ids.variant, condition: "NM", quantity: 2, unit_price_cents: "160" },
        ],
        expected_stock_versions: { [f.ids.variant]: 0 },
      });
      // First row READY; second row is a duplicate of the same variant/condition.
      expect(preview.rows[0]!.status).toBe("READY");
      expect(preview.rows[1]!.status).toBe("DUPLICATE");
    } finally { await f.close(); }
  });

  test("bulk keep allocation is aggregate and deterministic across conditions", async () => {
    const f = await listingsFixture({ seed: async (c, ids) => {
      await c.query('UPDATE "KeepOverride" SET keep=5 WHERE user_id=$1 AND variant_id=$2', [ids.seller, ids.variant]);
      await c.query('INSERT INTO "Lot"(id,user_id,variant_id,condition,quantity,unit_cost_cents,cost_provenance,acquired_at,fifo_tie_id) VALUES ($1,$2,$3,\'LP\',3,100,\'RECORDED\',now(),$1)', [randomUUID(), ids.seller, ids.variant]);
    }});
    try {
      const preview = await f.service.bulkPreview({
        rows: [
          { pricing_mode: "FLAT", variant_id: f.ids.variant, condition: "NM", quantity: 3, unit_price_cents: "150" },
          { pricing_mode: "FLAT", variant_id: f.ids.variant, condition: "LP", quantity: 3, unit_price_cents: "140" },
        ],
        expected_stock_versions: { [f.ids.variant]: 0 },
      });
      expect(preview.rows.map((row) => row.status)).toEqual(["READY", "UNAVAILABLE"]);
      const committed = await f.service.bulkCommit({ preview_token: preview.preview_token, idempotency_key: "aggregate-keep" });
      expect(committed.rows.map((row) => row.outcome)).toEqual(["CREATED", "SKIPPED"]);
      const offered = await f.db.c.query('SELECT coalesce(sum(quantity),0)::int n FROM "Listing" WHERE seller_id=$1 AND variant_id=$2 AND status=\'ACTIVE\'', [f.ids.seller, f.ids.variant]);
      expect(offered.rows[0].n).toBe(3);
    } finally { await f.close(); }
  });

  test("concurrent bulk commits preserve the aggregate keep floor", async () => {
    const f = await listingsFixture({ seed: async (c, ids) => {
      await c.query('UPDATE "KeepOverride" SET keep=5 WHERE user_id=$1 AND variant_id=$2', [ids.seller, ids.variant]);
      await c.query('INSERT INTO "Lot"(id,user_id,variant_id,condition,quantity,unit_cost_cents,cost_provenance,acquired_at,fifo_tie_id) VALUES ($1,$2,$3,\'LP\',3,100,\'RECORDED\',now(),$1)', [randomUUID(), ids.seller, ids.variant]);
    }});
    try {
      const [nm, lp] = await Promise.all([
        f.service.bulkPreview({ rows: [{ pricing_mode: "FLAT", variant_id: f.ids.variant, condition: "NM", quantity: 3, unit_price_cents: "150" }], expected_stock_versions: { [f.ids.variant]: 0 } }),
        f.service.bulkPreview({ rows: [{ pricing_mode: "FLAT", variant_id: f.ids.variant, condition: "LP", quantity: 3, unit_price_cents: "140" }], expected_stock_versions: { [f.ids.variant]: 0 } }),
      ]);
      expect(nm.rows[0]!.status).toBe("READY");
      expect(lp.rows[0]!.status).toBe("READY");
      const results = await Promise.all([
        f.service.bulkCommit({ preview_token: nm.preview_token, idempotency_key: "aggregate-concurrent-nm" }),
        f.service.bulkCommit({ preview_token: lp.preview_token, idempotency_key: "aggregate-concurrent-lp" }),
      ]);
      expect(results.flatMap((result) => result.rows).filter((row) => row.outcome === "CREATED")).toHaveLength(1);
      const offered = await f.db.c.query('SELECT coalesce(sum(quantity),0)::int n FROM "Listing" WHERE seller_id=$1 AND variant_id=$2 AND status=\'ACTIVE\'', [f.ids.seller, f.ids.variant]);
      expect(offered.rows[0].n).toBe(3);
    } finally { await f.close(); }
  });

  test("an expired bulk token is refused at commit, not only at preview", async () => {
    const f = await listingsFixture();
    try {
      const preview = await f.service.bulkPreview({
        rows: [{ pricing_mode: "FLAT", variant_id: f.ids.variant, condition: "NM", quantity: 1, unit_price_cents: "150" }],
        expected_stock_versions: { [f.ids.variant]: 0 },
      });
      const now = Date.now();
      vi.spyOn(Date, "now").mockReturnValue(now + 16 * 60 * 1000);
      try {
        await expect(f.service.bulkCommit({ preview_token: preview.preview_token, idempotency_key: "expired-commit" })).rejects.toThrow("PREVIEW_EXPIRED");
      } finally { vi.restoreAllMocks(); }
    } finally { await f.close(); }
  });

  test("bulk status reports a terminal failure for a row not committed", async () => {
    const f = await listingsFixture();
    try {
      const preview = await f.service.bulkPreview({
        rows: [{ pricing_mode: "FLAT", variant_id: f.ids.variant, condition: "NM", quantity: 1, unit_price_cents: "150" }],
        expected_stock_versions: { [f.ids.variant]: 0 },
      });
      const status = await f.service.bulkStatus({ preview_token: preview.preview_token, idempotency_key: "status-key" });
      expect(status.rows[0]!.outcome).toBe("FAILED");
      expect(status.rows[0]!.error_code).toBe("NOT_COMMITTED");
    } finally { await f.close(); }
  });

  test("bulk commit then status reconciles a committed row as CREATED (no double-apply)", async () => {
    const f = await listingsFixture();
    try {
      const preview = await f.service.bulkPreview({
        rows: [{ pricing_mode: "FLAT", variant_id: f.ids.variant, condition: "NM", quantity: 1, unit_price_cents: "150" }],
        expected_stock_versions: { [f.ids.variant]: 0 },
      });
      const committed = await f.service.bulkCommit({ preview_token: preview.preview_token, idempotency_key: "bulk-commit" });
      expect(committed.rows[0]!.outcome).toBe("CREATED");
      const status = await f.service.bulkStatus({ preview_token: preview.preview_token, idempotency_key: "bulk-commit" });
      expect(status.rows[0]!.outcome).toBe("CREATED");
      expect(status.rows[0]!.receipt_id).toBe(committed.rows[0]!.receipt_id);
      expect(Object.keys(status.rows[0]!).sort()).toEqual(["condition", "error_code", "listing_id", "outcome", "receipt_id", "row_index", "variant_id"]);
      for (const forbidden of ["object_key", "etag", "byte_size", "finalized_at", "upload_token_hash", "upload_token_expires_at", "upload_token_consumed_at", "upload_revoked_at"]) {
        expect(JSON.stringify(status)).not.toContain(`"${forbidden}"`);
      }
      // Re-commit with the same key does not duplicate.
      const again = await f.service.bulkCommit({ preview_token: preview.preview_token, idempotency_key: "bulk-commit" });
      expect(again.rows[0]!.receipt_id).toBe(committed.rows[0]!.receipt_id);
      const ids = await f.db.c.query('SELECT count(*)::int n FROM "Listing" WHERE seller_id=$1 AND variant_id=$2 AND quantity=1', [f.ids.seller, f.ids.variant]);
      expect(ids.rows[0].n).toBe(1);
    } finally { await f.close(); }
  });

  test("bulk transport failure returns terminal per-row partial results and retry is duplicate-safe", async () => {
    const f = await listingsFixture({ seed: async (c, ids) => {
      await c.query('INSERT INTO "Lot"(id,user_id,variant_id,condition,quantity,unit_cost_cents,cost_provenance,acquired_at,fifo_tie_id) VALUES ($1,$2,$3,\'LP\',1,100,\'RECORDED\',now(),$1)', [randomUUID(), ids.seller, ids.variant]);
    }});
    try {
      const preview = await f.service.bulkPreview({
        rows: [
          { pricing_mode: "FLAT", variant_id: f.ids.variant, condition: "NM", quantity: 1, unit_price_cents: "150" },
          { pricing_mode: "FLAT", variant_id: f.ids.variant, condition: "LP", quantity: 1, unit_price_cents: "140" },
        ],
        expected_stock_versions: { [f.ids.variant]: 0 },
      });
      const target = f.service as unknown as { createGuarded: (...args: unknown[]) => Promise<unknown> };
      const original = target.createGuarded.bind(f.service);
      let calls = 0;
      target.createGuarded = async (...args) => {
        calls += 1;
        if (calls === 2) throw new Error("injected transport failure");
        return original(...args);
      };
      const first = await f.service.bulkCommit({ preview_token: preview.preview_token, idempotency_key: "partial-transport" });
      expect(first.rows.map((row) => [row.outcome, row.error_code])).toEqual([["CREATED", null], ["FAILED", "TRANSPORT_FAILURE"]]);
      const status = await f.service.bulkStatus({ preview_token: preview.preview_token, idempotency_key: "partial-transport" });
      expect(status.rows.map((row) => row.outcome)).toEqual(["CREATED", "FAILED"]);
      const retry = await f.service.bulkCommit({ preview_token: preview.preview_token, idempotency_key: "partial-transport" });
      expect(retry.rows.map((row) => row.outcome)).toEqual(["CREATED", "CREATED"]);
      const count = await f.db.c.query('SELECT count(*)::int n FROM "Listing" WHERE seller_id=$1 AND variant_id=$2 AND quantity=1', [f.ids.seller, f.ids.variant]);
      expect(count.rows[0].n).toBe(2);
    } finally { await f.close(); }
  });

  test("close revokes outstanding upload capabilities for the listing", async () => {
    const f = await listingsFixture({ seed: async (c, ids) => {
      await c.query('INSERT INTO "ListingPhoto"(id,listing_id,object_key,position,label,upload_token_hash,upload_token_expires_at) VALUES ($1,$2,$3,0,\'\',\'hash\',now()+interval \'1 hour\')', [randomUUID(), ids.listing, "owner/listing/pending"]);
    }});
    try {
      const closed = await f.service.close({ listing_id: f.ids.listing, expected_version: 0, idempotency_key: "close-revoke" });
      expect(closed.current.status).toBe("CLOSED");
      const rows = await f.db.c.query('SELECT upload_revoked_at FROM "ListingPhoto" WHERE listing_id=$1', [f.ids.listing]);
      expect(rows.rows[0].upload_revoked_at).not.toBeNull();
    } finally { await f.close(); }
  });
});
