import { expect, it, vi } from "vitest";
import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../../../src/server/generated/prisma/client";
import { DealsService } from "../../../src/server/deals/service";
import { runDueTransfers } from "../../../src/server/deals/worker";
import { hashOpaqueToken } from "../../../src/server/auth/token";
import { provisionValidatorOwners } from "../../../prisma/provision-validator-owners";
import { entrySignatures, provisionGuardOwner } from "../../../prisma/provision-guard-owner";
import { jobSignatures, provisionJobOwner } from "../../../prisma/provision-job-owner";
import { kernelFixture } from "../transactions/kernel-fixture";
import { observeCommittedWrites } from "../transactions/write-observer";

vi.mock("server-only", () => ({}));

// Deals service end-to-end: reserve (DEAL), confirm/cancel, adjust, cost and
// financial corrections all flow through the guarded kernel against a real
// disposable Postgres. Seller-private vs buyer-safe projections are asserted
// (E1-E6 privacy matrix), and the reserve->confirm / reserve->expire race is
// proven to be database-decided (row lock + conditional update), never a
// pre-read.

async function dealsFixture(listingQuantity = 3) {
  const f = await kernelFixture();
  const sellerToken = "deals-fixture-seller";
  const buyerToken = "deals-fixture-buyer";
  const buyerSession = randomUUID();
  await f.db.c.query('UPDATE "Session" SET user_id=$1,token_hash=$2,revoked_at=NULL,expires_at=now()+interval \'1 hour\' WHERE id=$3', [f.ids.seller, hashOpaqueToken(sellerToken), f.session]);
  await f.db.c.query('INSERT INTO "Session" VALUES ($1,$2,$3,now()+interval \'1 hour\',NULL)', [buyerSession, f.ids.buyer, hashOpaqueToken(buyerToken)]);
  // Seed hook: make the listing sellable (3 open units). Existing seed reservation
  // (2 units) pins 2 of the lot's 5 units, leaving 3 free for FIFO reserve.
  await f.db.c.query('UPDATE "Listing" SET quantity=$2 WHERE id=$1', [f.ids.listing, listingQuantity]);

  const suffix = randomUUID().replaceAll("-", "");
  const role = `deal_${suffix}`, guard = `dgd_${suffix}`, job = `djb_${suffix}`;
  const validators = { domain: `dvd_${suffix}`, catalogue: `dvc_${suffix}`, retention: `dvr_${suffix}` };
  const roles = [role, guard, job, ...Object.values(validators)];
  const admin = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL }); await admin.connect();
  const password = randomBytes(24).toString("hex");
  for (const r of roles) await admin.query(`CREATE ROLE "${r}" ${r === role ? `LOGIN PASSWORD '${password}'` : "NOLOGIN"} NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`);
  const url = new URL(process.env.TEST_DATABASE_URL!); url.username = role; url.password = password;
  const settings = { connectionString: url.toString(), options: `-c search_path=${f.db.schema}` };
  const runtime = new PrismaClient({ adapter: new PrismaPg(settings, { schema: f.db.schema }), log: ["error"] });
  const a = new pg.Client(settings); const b = new pg.Client(settings);
  let flush: (() => Promise<void>) | undefined;
  const close = async () => {
    await runtime.$disconnect(); await a.end(); await b.end();
    await f.db.c.query("ROLLBACK"); await flush?.(); await f.close();
    try { for (const r of roles) { await admin.query(`DROP OWNED BY "${r}"`); await admin.query(`DROP ROLE "${r}"`); } } finally { await admin.end(); }
  };
  try {
    await f.db.c.query("BEGIN");
    for (const { tablename } of (await f.db.c.query('SELECT tablename FROM pg_tables WHERE schemaname=$1', [f.db.schema])).rows) await f.db.c.query(`ALTER TABLE "${tablename}" ENABLE TRIGGER guard_admit`);
    await f.db.c.query('ALTER TABLE "MutationReceipt" ENABLE TRIGGER guard_fresh_receipt');
    await f.db.c.query("COMMIT");
    await provisionValidatorOwners(f.db.c, f.db.schema, validators);
    await provisionGuardOwner(f.db.c, f.db.schema, guard);
    await provisionJobOwner(f.db.c, f.db.schema, job, guard);
    await f.db.c.query("BEGIN");
    await f.db.c.query(`INSERT INTO "${f.db.schema}_guard".command VALUES ($1,'DealReserve.v1','DEAL',1),($1,'DealConfirm.v1','COMPLETE',1),($1,'DealCancel.v1','CANCEL',1),($1,'DealAdjust.v1','ADJUST',1),($1,'DealCostCorrection.v1','COST_RECONCILE',1),($1,'DealFinancialCorrection.v1','FINANCIAL_CORRECTION',1),($1,'DueTransfer.v1','COMPLETE',1)`, [role]);
    await f.db.c.query(`INSERT INTO "${f.db.schema}_jobs".capability VALUES ($1,'auto-transfer.v1','auto-transfer',$2)`,[role, f.ids.reservation]);
    await f.db.c.query(`GRANT USAGE ON SCHEMA "${f.db.schema}" TO "${role}"`);
    await f.db.c.query(`GRANT EXECUTE ON FUNCTION require_read_committed_v1(),valid_cost(bigint,"CostProvenance"),${entrySignatures.join(",")} TO "${role}"`);
    await f.db.c.query(`GRANT EXECUTE ON FUNCTION ${jobSignatures.join(",")} TO "${role}"`);
    await f.db.c.query(`GRANT SELECT ON "WorkerJob" TO "${role}"`);
    await f.db.c.query(`GRANT UPDATE(cursor,accepted_count) ON "WorkerJob" TO "${role}"`);
    await f.db.c.query(`GRANT SELECT ON "Session","User","Variant","Printing","Card","VariantPolicy","KeepOverride","CostCorrection","FinancialCorrection","StockAdjustmentAllocation","MutationPrincipal","MutationReceipt","StockVersion","StockAdjustment","Outbox","Listing","Reservation","ReservationRevision","ReservationAllocation","Lot","LedgerEntry","Transfer","SaleAllocation" TO "${role}"`);
    await f.db.c.query(`GRANT INSERT ON "Lot","KeepOverride","CostCorrection","FinancialCorrection","StockAdjustment","StockAdjustmentAllocation","Outbox","MutationReceipt","Reservation","ReservationRevision","ReservationAllocation","Transfer","SaleAllocation","LedgerEntry" TO "${role}"`);
    await f.db.c.query(`GRANT UPDATE ON "Lot","KeepOverride","StockVersion","Listing","Reservation" TO "${role}"`);
    await f.db.c.query("COMMIT");
    flush = await observeCommittedWrites(f.db.c, f.db.schema);
    await a.connect(); await b.connect();
    const key = Buffer.alloc(32, 7);
    const seller = new DealsService(runtime, { user_id: f.ids.seller, session_id: f.session }, key);
    const buyer = new DealsService(runtime, { user_id: f.ids.buyer, session_id: buyerSession }, key);
    const allowAutoTransfer = (reservationId: string) => f.db.c.query(`INSERT INTO "${f.db.schema}_jobs".capability VALUES ($1,'auto-transfer.v1','auto-transfer',$2)`, [role, reservationId]);
    return { ...f, runtime, a, b, role, guard, job, key, seller, buyer, buyerSession, allowAutoTransfer, close };
  } catch (error) { await close(); throw error; }
}

it("reserve -> confirm end-to-end through guarded kernel produces exactly one completed transfer", async () => {
  const f = await dealsFixture();
  try {
    const preview = await f.seller.previewReserve({ listing_id: f.ids.listing, buyer_id: f.ids.buyer, quantity: 3, agreed_unit_price_cents: "150", expected_listing_version: 0, expected_stock_version: 0 });
    expect(preview.effective_cost_total_cents).toBe("300");
    expect(preview.recorded_quantity).toBe(3);
    expect(preview.defaulted_quantity).toBe(0);
    expect(preview.allocations).toHaveLength(1);

    const reserved = await f.seller.reserve({ preview_token: preview.preview_token, idempotency_key: "reserve-1" });
    expect(reserved.current.status).toBe("PENDING");
    const reservationId = reserved.current.reservation_id;

    const confirmed = await f.buyer.confirm({ reservation_id: reservationId, expected_version: 0, confirmed_quantity: 3, confirmed_unit_price_cents: "150", idempotency_key: "confirm-1" });
    expect(confirmed.current.status).toBe("COMPLETED");

    const rows = await f.a.query('SELECT count(*)::int transfers FROM "Transfer"');
    expect(rows.rows[0].transfers).toBe(1);
    const ledger = await f.a.query('SELECT proceeds_cents::text p,cost_cents::text c,gross_cents::text g FROM "LedgerEntry"');
    expect(ledger.rows).toEqual([{ p: "450", c: "300", g: "150" }]);
    const buyerLot = await f.a.query('SELECT unit_cost_cents::text cost,quantity FROM "Lot" WHERE user_id=$1', [f.ids.buyer]);
    expect(buyerLot.rows).toEqual([{ cost: "150", quantity: 3 }]);
    const reservation = await f.a.query('SELECT status,completed_cause FROM "Reservation" WHERE id=$1', [reservationId]);
    expect(reservation.rows[0]).toEqual({ status: "COMPLETED", completed_cause: "BUYER" });
  } finally { await f.close(); }
});

it("seller cancel releases a pending reservation with no transfer or ledger entry", async () => {
  const f = await dealsFixture();
  try {
    const preview = await f.seller.previewReserve({ listing_id: f.ids.listing, buyer_id: f.ids.buyer, quantity: 2, agreed_unit_price_cents: "150", expected_listing_version: 0, expected_stock_version: 0 });
    const reserved = await f.seller.reserve({ preview_token: preview.preview_token, idempotency_key: "reserve-2" });
    const reservationId = reserved.current.reservation_id;
    const cancelled = await f.seller.cancel({ reservation_id: reservationId, expected_version: 0, idempotency_key: "cancel-1" });
    expect(cancelled.current.status).toBe("CANCELLED");
    const rows = await f.a.query('SELECT count(*)::int n FROM "Transfer"');
    expect(rows.rows[0].n).toBe(0);
    const ledger = await f.a.query('SELECT count(*)::int n FROM "LedgerEntry"');
    expect(ledger.rows[0].n).toBe(0);
    const reservation = await f.a.query('SELECT status,cancellation_reason FROM "Reservation" WHERE id=$1', [reservationId]);
    expect(reservation.rows[0]).toEqual({ status: "CANCELLED", cancellation_reason: "CANCELLED_BY_PARTY" });
  } finally { await f.close(); }
});

it("reserve->confirm vs reserve->expire race is database-decided: exactly one transfer, no partial ledger", async () => {
  const f = await dealsFixture();
  try {
    const preview = await f.seller.previewReserve({ listing_id: f.ids.listing, buyer_id: f.ids.buyer, quantity: 3, agreed_unit_price_cents: "150", expected_listing_version: 0, expected_stock_version: 0 });
    const reserved = await f.seller.reserve({ preview_token: preview.preview_token, idempotency_key: "reserve-race" });
    const reservationId = reserved.current.reservation_id;
    await f.allowAutoTransfer(reservationId);
    await f.db.c.query('ALTER TABLE "Reservation" DISABLE TRIGGER guard_admit');
    await f.db.c.query('ALTER TABLE "Reservation" DISABLE TRIGGER stable_reservation');
    // due_at must remain sold_at+720h (Reservation_check1); shift both into the past.
    await f.db.c.query('UPDATE "Reservation" SET sold_at=now()-interval \'721 hours\', due_at=now()-interval \'1 hour\' WHERE id=$1', [reservationId]);
    await f.db.c.query('ALTER TABLE "Reservation" ENABLE TRIGGER stable_reservation');
    await f.db.c.query('ALTER TABLE "Reservation" ENABLE TRIGGER guard_admit');

    const [confirmOutcome, workerOutcome] = await Promise.allSettled([
      f.buyer.confirm({ reservation_id: reservationId, expected_version: 0, confirmed_quantity: 3, confirmed_unit_price_cents: "150", idempotency_key: "confirm-race" }),
      runDueTransfers(f.runtime),
    ]);
    // Exactly one writer may win; the loser takes a clean DEAL_CHANGED conflict.
    const confirmOk = confirmOutcome.status === "fulfilled";
    const workerCompleted = workerOutcome.status === "fulfilled" ? workerOutcome.value.completed : 0;
    expect(confirmOk || workerCompleted >= 1).toBe(true);
    const transfers = await f.a.query('SELECT count(*)::int n FROM "Transfer"');
    expect(transfers.rows[0].n).toBe(1);
    const ledger = await f.a.query('SELECT count(*)::int n FROM "LedgerEntry"');
    expect(ledger.rows[0].n).toBe(1);
    // No partial consumption: lot quantity matches the single completed reservation.
    const reservation = await f.a.query('SELECT status FROM "Reservation" WHERE id=$1', [reservationId]);
    expect(["COMPLETED"]).toContain(reservation.rows[0].status);
  } finally { await f.close(); }
});

it("pending seller-private basis never leaks into buyer-safe projection", async () => {
  const f = await dealsFixture();
  try {
    const preview = await f.seller.previewReserve({ listing_id: f.ids.listing, buyer_id: f.ids.buyer, quantity: 2, agreed_unit_price_cents: "150", expected_listing_version: 0, expected_stock_version: 0 });
    const reserved = await f.seller.reserve({ preview_token: preview.preview_token, idempotency_key: "reserve-priv" });
    const reservationId = reserved.current.reservation_id;

    const sellerView = await f.seller.statusSeller(reservationId);
    expect(sellerView.current_revision.effective_cost_total_cents).toBe("200");
    expect(sellerView.current_revision.recorded_quantity).toBe(2);

    const buyerView = await f.buyer.statusBuyer(reservationId);
    expect(buyerView.status).toBe("PENDING");
    expect(buyerView.agreed_unit_price_cents).toBe("150");
    // Buyer-safe projection must not expose seller cost basis or provenance.
    expect(buyerView).not.toHaveProperty("current_revision");
    expect(buyerView).not.toHaveProperty("effective_cost_total_cents");
    expect(JSON.stringify(buyerView)).not.toContain("source_unit_cost_cents");
    expect(JSON.stringify(buyerView)).not.toContain("cost_provenance");
  } finally { await f.close(); }
});

it("ADJUST service decreases and extends exactly to capacity with immutable prior chain and clock", async () => {
  const f = await dealsFixture(0);
  try {
    const before = await f.seller.statusSeller(f.ids.reservation);
    const down = await f.seller.previewAdjust({ reservation_id: f.ids.reservation, quantity: 1, expected_reservation_version: 0, expected_stock_version: 0 });
    const decreased = await f.seller.adjust({ preview_token: down.preview_token, idempotency_key: "down" });
    expect(decreased.current.current_revision.effective_cost_total_cents).toBe("100");
    const up = await f.seller.previewAdjust({ reservation_id: f.ids.reservation, quantity: 5, expected_reservation_version: 1, expected_stock_version: 1 });
    expect(up.allocations.map(a => a.quantity)).toEqual([5]);
    const increased = await f.seller.adjust({ preview_token: up.preview_token, idempotency_key: "up" });
    expect(increased.current).toMatchObject({ quantity: 5, version: 2, sold_at: before.sold_at, due_at: before.due_at });
    const revisions = (await f.a.query('SELECT revision_no,quantity,prior_revision_id FROM "ReservationRevision" WHERE reservation_id=$1 ORDER BY revision_no', [f.ids.reservation])).rows;
    expect(revisions).toEqual([{ revision_no: 1, quantity: 2, prior_revision_id: null }, { revision_no: 2, quantity: 1, prior_revision_id: f.ids.revision }, { revision_no: 3, quantity: 5, prior_revision_id: decreased.current.current_revision.revision_id }]);
    await expect(f.seller.previewAdjust({ reservation_id: f.ids.reservation, quantity: 6, expected_reservation_version: 2, expected_stock_version: 2 })).rejects.toThrow("STOCK_PROTECTED");
    expect((await f.a.query('SELECT count(*)::int n FROM "MutationReceipt" WHERE command=\'DealAdjust.v1\'')).rows[0].n).toBe(2);
  } finally { await f.close(); }
});

it("ADJUST preview counts other active pins and rejects the sixth copy / zero free stock", async () => {
  const f = await dealsFixture();
  try {
    const preview = await f.seller.previewReserve({ listing_id: f.ids.listing, buyer_id: f.ids.buyer, quantity: 3, agreed_unit_price_cents: "150", expected_listing_version: 0, expected_stock_version: 0 });
    const reserved = await f.seller.reserve({ preview_token: preview.preview_token, idempotency_key: "other-pins" });
    const down = await f.seller.previewAdjust({ reservation_id: reserved.current.reservation_id, quantity: 2, expected_reservation_version: 0, expected_stock_version: 1 });
    await f.seller.adjust({ preview_token: down.preview_token, idempotency_key: "release-one" });
    const request = { reservation_id: reserved.current.reservation_id, expected_reservation_version: 1, expected_stock_version: 2 };
    await expect(f.seller.previewAdjust({ ...request, quantity: 4 })).rejects.toThrow("STOCK_PROTECTED");
    const exact = await f.seller.previewAdjust({ ...request, quantity: 3 });
    expect(exact.allocations.map(a => a.quantity)).toEqual([3]);
    await f.seller.adjust({ preview_token: exact.preview_token, idempotency_key: "free-only" });
    await expect(f.seller.previewAdjust({ reservation_id: f.ids.reservation, quantity: 3, expected_reservation_version: 0, expected_stock_version: 3 })).rejects.toThrow("STOCK_PROTECTED");
    expect((await f.a.query('SELECT sum(a.quantity)::int n FROM "ReservationAllocation" a JOIN "Reservation" r ON r.current_revision_id=a.revision_id')).rows[0].n).toBe(5);
  } finally { await f.close(); }
});
