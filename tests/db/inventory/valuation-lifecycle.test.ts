import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { inventoryFixture } from "./fixture";
import { InventoryValuationReader, type ReferencePolicy } from "../../../src/server/inventory/valuation";
const fixturePolicy: ReferencePolicy = { MTG: { SCRYFALL: { enabled: true, rights: "VERIFIED" } } };

// E6 lifecycle: 1000 UNKNOWN-cost copies @ $0.80 reference, with a PENDING
// 500-copy reservation @ $0.50. Pending copies are still owned and must be
// valued exactly once, so the current value stays $800.00 (not $400). This is
// one persisted collection read through the real reader, not two preseeded
// states; completion (remaining 500 -> $400, proceeds $250) is B4's separate
// once-only proof and is not renamed into a manual inventory remove here.
it("E6 pending 500 preserves $800 for 1000 UNKNOWN-cost stock through the real persisted reader", async () => {
  const lot1000 = randomUUID(), listing = randomUUID(), reservation = randomUUID(), revision = randomUUID(), allocation = randomUUID(), principal = randomUUID(), receipt = randomUUID();
  const f = await inventoryFixture({ seed: async (c, ids) => {
    await c.query("BEGIN");
    try {
      await c.query('INSERT INTO "MutationPrincipal" VALUES ($1,\'USER\',$2,NULL)', [principal, ids.seller]);
      await c.query('INSERT INTO "MutationReceipt"(id,principal_id,command,client_key,payload_hash,resource_kind,resource_id,result_version,outcome) VALUES ($1,$2,\'Reserve.v1\',$3,$4,\'Reservation\',$5,0,\'ACCEPTED\')', [receipt, principal, "pending-500", "c".repeat(64), reservation]);
      await c.query('INSERT INTO "Listing"(id,seller_id,variant_id,condition,quantity,unit_price_cents,status) VALUES ($1,$2,$3,\'NM\',0,50,\'ACTIVE\')', [listing, ids.seller, ids.variant]);
      await c.query('INSERT INTO "Lot"(id,user_id,variant_id,condition,quantity,unit_cost_cents,cost_provenance,acquired_at,fifo_tie_id) VALUES ($1,$2,$3,\'NM\',1000,NULL,\'UNKNOWN\',now(),$1)', [lot1000, ids.seller, ids.variant]);
      await c.query('INSERT INTO "PricePoint"(id,variant_id,source,currency,quote_type,source_scope,value_cents,as_of) VALUES ($1,$2,\'SCRYFALL\',\'USD\',\'USD\',\'FINISH\',80,now())', [randomUUID(), ids.variant]);
      await c.query('INSERT INTO "Reservation"(id,listing_id,buyer_id,seller_id,variant_id,condition,quantity,agreed_unit_price_cents,status,sold_at,due_at,original_revision_id,current_revision_id,created_receipt_id) VALUES ($1,$2,$3,$4,$5,\'NM\',500,50,\'PENDING\',now(),now()+interval \'720 hours\',$6,$6,$7)', [reservation, listing, ids.buyer, ids.seller, ids.variant, revision, receipt]);
      await c.query('INSERT INTO "ReservationRevision"(id,reservation_id,revision_no,quantity,agreed_unit_price_cents,effective_cost_total_cents,recorded_quantity,defaulted_quantity,actor_id,cause) VALUES ($1,$2,1,500,50,0,0,500,$3,\'RESERVE\')', [revision, reservation, ids.seller]);
      await c.query('INSERT INTO "ReservationAllocation"(id,reservation_id,revision_id,lot_id,seller_id,variant_id,condition,ordinal,quantity,source_unit_cost_cents,cost_provenance,effective_unit_cost_cents,defaulted,lot_cost_version,lot_version_at_accept) VALUES ($1,$2,$3,$4,$5,$6,\'NM\',1,500,NULL,\'UNKNOWN\',0,true,0,0)', [allocation, reservation, revision, lot1000, ids.seller, ids.variant]);
      await c.query("COMMIT");
    } catch (error) { await c.query("ROLLBACK"); throw error; }
  } });
  try {
    await f.db.c.query(`GRANT SELECT ON "PricePoint" TO "${f.role}"`);
    const before = await f.service.read(f.ids.variant);
    expect(before).toMatchObject({ owned: 1000, reserved: 500, offered: 0, keep: 4 });
    const result = await new InventoryValuationReader(f.runtime, { user_id: f.ids.seller, session_id: f.session }, fixturePolicy).read();
    expect(result.current_value).toEqual({ amount_cents: "80000", currency: "USD" });
    expect(result).toMatchObject({ status: "COMPLETE", total_quantity: 1000, priced_quantity: 1000, stale_quantity: 0, unvalued_quantity: 0 });
    // The pending 500 remain owned and valued once, so value is unchanged by the
    // reservation and no sale/P/L effect exists yet.
    expect((await f.a.query('SELECT status,quantity,agreed_unit_price_cents::text FROM "Reservation" WHERE id=$1', [reservation])).rows).toEqual([{ status: "PENDING", quantity: 500, agreed_unit_price_cents: "50" }]);
    expect((await f.a.query('SELECT lot_id,quantity FROM "ReservationAllocation" WHERE reservation_id=$1', [reservation])).rows).toEqual([{ lot_id: lot1000, quantity: 500 }]);
    expect((await f.a.query('SELECT count(*)::int n FROM "LedgerEntry"')).rows[0].n).toBe(0);
    expect((await f.a.query('SELECT count(*)::int n FROM "Transfer"')).rows[0].n).toBe(0);
    expect(await f.service.read(f.ids.variant)).toEqual(before);
  } finally { await f.close(); }
});
