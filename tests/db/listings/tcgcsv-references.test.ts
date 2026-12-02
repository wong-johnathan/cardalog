import { randomUUID } from "node:crypto";
import { expect, test, vi } from "vitest";
import { listingsFixture } from "./fixture";
import { MarketplaceReader } from "../../../src/server/listings/public";

vi.mock("server-only", () => ({}));

test("marketplace and bulk previews apply the same TCGCSV approval, exact variant and latest quote semantics", async () => {
  const f = await listingsFixture({ seed: async (c, ids) => {
    // Isolated authored market observations, never a copied provider dataset.
    await c.query(`INSERT INTO "ProviderApproval"(game_code,source,approval_ref,approved_at,enabled) VALUES('MTG','TCGCSV','test-only approval evidence',now()-interval '1 hour',true)`);
    await c.query('INSERT INTO "SourceIdentity"(game_code,source,source_id,target_kind,target_id) VALUES(\'MTG\',\'TCGCSV\',\'123:NORMAL\',\'VARIANT\',$1)', [ids.variant]);
    await c.query('INSERT INTO "UserProfile"(user_id,display_name) VALUES($1,\'Seller\')', [ids.seller]);
    await c.query('INSERT INTO "Lot"(id,user_id,variant_id,condition,quantity,unit_cost_cents,cost_provenance,acquired_at,fifo_tie_id) VALUES($1,$2,$3,\'HP\',1,100,\'RECORDED\',now(),$1)', [randomUUID(), ids.seller, ids.variant]);
    for (const [source, type, price, age] of [["SCRYFALL", "USD", 90000, "10 minutes"], ["TCGCSV", "MARKET", 100, "29 hours"]] as const) {
      await c.query('INSERT INTO "PricePoint"(id,variant_id,source,currency,quote_type,source_scope,value_cents,as_of) VALUES($1,$2,$3,\'USD\',$4,\'FINISH\',$5,now()-$6::interval)', [randomUUID(), ids.variant, source, type, price, age]);
    }
  } });
  try {
    await f.db.c.query(`GRANT SELECT ON "UserProfile","Review","Reference" TO "${f.role}"`);
    const listing = (await f.service.create({ variant_id: f.ids.variant, condition: "NM", quantity: 1, unit_price_cents: "900",
      expected_stock_version: 0, idempotency_key: randomUUID() })).current;
    const reader = new MarketplaceReader(f.runtime);
    expect((await reader.read(listing.listing_id)).reference).toMatchObject({ amount_cents: "100", currency: "USD", source: "TCGCSV",
      quote_type: "MARKET", source_scope: "FINISH", freshness: "STALE" });
    const preview = (accept_stale = false) => f.service.bulkPreview({
      rows: [{ pricing_mode: "REFERENCE", variant_id: f.ids.variant, condition: "HP", quantity: 1, adjustment_bps: 5000, floor_cents: "0", accept_stale }],
      expected_stock_versions: { [f.ids.variant]: 1 },
    });
    expect((await preview()).rows[0]).toMatchObject({ status: "UNPRICED" });
    expect((await preview(true)).rows[0]).toMatchObject({ status: "READY", unit_price_cents: "150" });
    // Newer unavailable observation must mask the old non-null value in both
    // public comparison and bulk reference-adjusted asking price.
    await f.db.c.query('ALTER TABLE "PricePoint" DISABLE TRIGGER guard_admit');
    try {
      await f.db.c.query(`INSERT INTO "PricePoint"(id,variant_id,source,currency,quote_type,source_scope,value_cents,as_of)
        VALUES($1,$2,'TCGCSV','USD','MARKET','FINISH',NULL,now()-interval '1 hour')`, [randomUUID(), f.ids.variant]);
    } finally { await f.db.c.query('ALTER TABLE "PricePoint" ENABLE TRIGGER guard_admit'); }
    expect((await reader.read(listing.listing_id)).reference).toBeNull();
    expect((await preview(true)).rows[0]).toMatchObject({ status: "UNPRICED" });

    await f.db.c.query('UPDATE "ProviderApproval" SET enabled=false WHERE game_code=\'MTG\' AND source=\'TCGCSV\'');
    expect(await reader.browse({ game: "MTG" })).toMatchObject({ rows: [], total: 0 });
    await expect(reader.read(listing.listing_id)).rejects.toThrow("NOT_FOUND");
    expect((await preview(true)).rows[0]).toMatchObject({ status: "UNPRICED" });
    // Retained owner listing remains available with its own chosen asking
    // price. Source revocation neither removes it nor displays provider data.
    expect(await f.service.readSeller(listing.listing_id)).toMatchObject({ listing_id: listing.listing_id, unit_price: { amount_cents: "900" }, status: "ACTIVE" });
  } finally { await f.close(); }
});
