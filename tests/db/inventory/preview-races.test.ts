import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { executeGuarded } from "../../../src/server/transactions/kernel";
import type { Tx } from "../../../src/server/transactions/locks";
import { handleInventoryRequest } from "../../../src/server/inventory/http";
import { inventoryFixture } from "./fixture";

beforeEach(() => vi.stubEnv("CARDALOG_TRUSTED_ORIGIN", "http://localhost"));
afterEach(() => vi.unstubAllEnvs());

// A real guarded DEAL writer, not a migrator mutation or a fake pin. B4's
// product reserve adapter is outside this B3 seam test.
async function raceFixture() {
  const target = randomUUID();
  const f = await inventoryFixture({ fresh: false, seed: async (c, ids) => {
    await c.query('INSERT INTO "Lot"(id,user_id,variant_id,condition,quantity,unit_cost_cents,cost_provenance,acquired_at,fifo_tie_id) VALUES ($1,$2,$3,\'NM\',7,NULL,\'UNKNOWN\',now()-interval \'1 day\',$1)', [target, ids.seller, ids.variant]);
    await c.query('UPDATE "Listing" SET quantity=1 WHERE id=$1', [ids.listing]);
  } });
  await f.db.c.query(`INSERT INTO "${f.db.schema}_guard".command VALUES ($1,'InventoryReserveFixture.v1','DEAL',1)`, [f.role]);
  await f.db.c.query(`GRANT INSERT ON "Reservation","ReservationRevision","ReservationAllocation" TO "${f.role}"`);
  await f.db.c.query(`GRANT UPDATE ON "Listing" TO "${f.role}"`);
  const reservation = randomUUID(), revision = randomUUID(), allocation = randomUUID();
  let entered!: () => void, release!: () => void;
  const locked = new Promise<void>(resolve => { entered = resolve; });
  const proceed = new Promise<void>(resolve => { release = resolve; });
  const definition = {
    ...f.definition, command: "InventoryReserveFixture.v1",
    discover: async () => ({ kind: "DEAL" as const, seller: f.ids.seller, buyer: f.ids.buyer, variant: f.ids.variant, listing_ids: [f.ids.listing], reservation_ids: [reservation], lot_ids: [target], new_revision_id: revision }),
    mutate: async (tx: Tx, receipt: string) => {
      entered(); await proceed;
      await tx.$executeRawUnsafe('UPDATE "Listing" SET quantity=quantity-1,version=version+1 WHERE id=$1::uuid', f.ids.listing);
      await tx.$executeRawUnsafe(`INSERT INTO "Reservation"(id,listing_id,buyer_id,seller_id,variant_id,condition,quantity,agreed_unit_price_cents,status,sold_at,due_at,original_revision_id,current_revision_id,created_receipt_id) VALUES ($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,'NM',1,150,'PENDING',now(),now()+interval '720 hours',$6::uuid,$6::uuid,$7::uuid)`, reservation, f.ids.listing, f.ids.buyer, f.ids.seller, f.ids.variant, revision, receipt);
      await tx.$executeRawUnsafe(`INSERT INTO "ReservationRevision"(id,reservation_id,revision_no,quantity,agreed_unit_price_cents,effective_cost_total_cents,recorded_quantity,defaulted_quantity,actor_id,cause) VALUES ($1::uuid,$2::uuid,1,1,150,0,0,1,$3::uuid,'RESERVE')`, revision, reservation, f.ids.seller);
      await tx.$executeRawUnsafe(`INSERT INTO "ReservationAllocation" SELECT $1::uuid,$2::uuid,$3::uuid,id,user_id,variant_id,condition,1,1,unit_cost_cents,cost_provenance,0,true,cost_version,version FROM "Lot" WHERE id=$4::uuid`, allocation, reservation, revision, target);
      await tx.$executeRawUnsafe('UPDATE "StockVersion" SET version=version+1 WHERE user_id=$1::uuid AND variant_id=$2::uuid', f.ids.seller, f.ids.variant);
      await tx.$executeRawUnsafe(`INSERT INTO "Outbox" VALUES ($1::uuid,'Reserved','{}','Reservation',$2::uuid,0,'PENDING',0)`, receipt, reservation);
      return { resource_kind: "Reservation", resource_id: reservation, result_version: 0, outcome: "ACCEPTED" };
    }, project: async () => ({ reservation }),
  };
  return { ...f, target, reservation, revision, locked, release, reserve: () => executeGuarded(f.runtime, definition, "reserve-race", { value: 1 }) };
}

test.each(["COST", "TRIM", "REMOVE", "RECLASSIFY"] as const)("%s preview loses to a newly accepted pin in a second PostgreSQL session, with no loser effects", async operation => {
  const f = await raceFixture();
  try {
    const before = await f.service.read(f.ids.variant);
    const cost = { lot_id: f.target, expected_stock_version: 0, expected_lot_version: 0, expected_cost_version: 0, cost: { unit_cost: { amount_cents: "25", currency: "USD" as const }, cost_provenance: "RECORDED" as const }, reason: "New receipt" };
    const preview = operation === "COST" ? await f.service.previewCost(cost)
      : operation === "TRIM" ? await f.service.preview({ operation: "TRIM", variant_id: f.ids.variant, expected_stock_version: 0 })
      : operation === "REMOVE" ? await f.service.preview({ operation: "REMOVE", variant_id: f.ids.variant, expected_stock_version: 0, condition: "NM", quantity: 7 })
      : await f.service.preview({ operation: "RECLASSIFY", variant_id: f.ids.variant, expected_stock_version: 0, condition: "NM", to_condition: "LP", quantity: 7 });
    const winner = f.reserve();
    await f.locked; // Reservation owns the ordered owner/stock/lot locks.
    const loser = handleInventoryRequest(new Request("http://localhost/api/collection/trim", { method: "POST", headers: { origin: "http://localhost", "content-type": "application/json" }, body: JSON.stringify({ ...(operation === "COST" ? cost : {}), preview_token: preview.preview_token, idempotency_key: "loser" }) }), operation === "COST" ? "COST" : operation, { resolve: async () => f.service });
    // Prove overlap and two backends, rather than a sequential stale-token test.
    let blocked = false;
    for (let i = 0; i < 100; i++) {
      const rows = await f.db.c.query("SELECT pid FROM pg_stat_activity WHERE usename=$1 AND wait_event_type='Lock'", [f.role]);
      if (rows.rowCount) { blocked = true; break; }
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    f.release();
    await winner;
    const response = await loser;
    expect(blocked).toBe(true);
    expect(response.status).toBe(409);
    const after = await f.service.read(f.ids.variant);
    expect(after.stock_version).toBe(1); // Only reserve increments; loser does not.
    expect(after.lots).toEqual(before.lots);
    expect(after).toMatchObject({ owned: 12, reserved: 3, offered: 0 });
    expect((await f.a.query('SELECT current_revision_id FROM "Reservation" WHERE id=$1', [f.reservation])).rows).toEqual([{ current_revision_id: f.revision }]);
    expect((await f.a.query('SELECT lot_id,quantity,source_unit_cost_cents,cost_provenance,lot_cost_version,lot_version_at_accept FROM "ReservationAllocation" WHERE reservation_id=$1', [f.reservation])).rows).toEqual([{ lot_id: f.target, quantity: 1, source_unit_cost_cents: null, cost_provenance: "UNKNOWN", lot_cost_version: 0, lot_version_at_accept: 0 }]);
    expect((await f.a.query('SELECT lot_id,quantity FROM "ReservationAllocation" WHERE reservation_id=$1', [f.ids.reservation])).rows).toEqual([{ lot_id: f.ids.lot, quantity: 2 }]);
    for (const table of ["CostCorrection", "StockAdjustment", "StockAdjustmentAllocation", "Transfer", "LedgerEntry"]) expect((await f.a.query(`SELECT count(*)::int n FROM "${table}"`)).rows[0].n).toBe(0);
    expect((await f.a.query('SELECT command FROM "MutationReceipt" WHERE client_key IN (\'loser\',\'reserve-race\')')).rows).toEqual([{ command: "InventoryReserveFixture.v1" }]);
    expect((await f.a.query('SELECT count(*)::int n FROM "Outbox"')).rows[0].n).toBe(1);
  } finally { f.release(); await f.close(); }
});
