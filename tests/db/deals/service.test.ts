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
import { InventoryValuationReader } from "../../../src/server/inventory/valuation";
import { getRuntime } from "../../../src/server/deals/runtime";
import { GET as statusRoute } from "../../../app/api/transactions/status/route";
import { POST as reservePreviewRoute } from "../../../app/api/transactions/preview/route";
import { POST as reserveRoute } from "../../../app/api/transactions/reserve/route";
import { POST as adjustPreviewRoute } from "../../../app/api/transactions/[id]/preview/route";
import { POST as adjustRoute } from "../../../app/api/transactions/[id]/adjust/route";
import { POST as costRoute } from "../../../app/api/transactions/[id]/cost-correction/route";
import { POST as financialRoute } from "../../../app/api/transactions/[id]/financial-correction/route";
import { POST as confirmRoute } from "../../../app/api/transactions/[id]/confirm/route";
import { POST as cancelRoute } from "../../../app/api/transactions/[id]/cancel/route";
import { commitAckProxy } from "../transactions/commit-proxy";
import type { Tx } from "../../../src/server/transactions/locks";

vi.mock("server-only", () => ({}));
// Resolve the Next-only alias to the real module; no service or auth stub.
vi.mock("@/server/deals/runtime", () => import("../../../src/server/deals/runtime"));

// Deals service end-to-end: reserve (DEAL), confirm/cancel, adjust, cost and
// financial corrections all flow through the guarded kernel against a real
// disposable Postgres. Seller-private vs buyer-safe projections are asserted
// (E1-E6 privacy matrix), and the reserve->confirm / reserve->expire race is
// proven to be database-decided (row lock + conditional update), never a
// pre-read.

async function dealsFixture(listingQuantity = 3, seed?: (f: Awaited<ReturnType<typeof kernelFixture>>) => Promise<void>) {
  const f = await kernelFixture();
  const sellerToken = "deals-fixture-seller";
  const buyerToken = "deals-fixture-buyer";
  const buyerSession = randomUUID();
  await f.db.c.query('UPDATE "Session" SET user_id=$1,token_hash=$2,revoked_at=NULL,expires_at=now()+interval \'1 hour\' WHERE id=$3', [f.ids.seller, hashOpaqueToken(sellerToken), f.session]);
  await f.db.c.query('INSERT INTO "Session" VALUES ($1,$2,$3,now()+interval \'1 hour\',NULL)', [buyerSession, f.ids.buyer, hashOpaqueToken(buyerToken)]);
  // Seed hook: make the listing sellable (3 open units). Existing seed reservation
  // (2 units) pins 2 of the lot's 5 units, leaving 3 free for FIFO reserve.
  await f.db.c.query('UPDATE "Listing" SET quantity=$2 WHERE id=$1', [f.ids.listing, listingQuantity]);
  await seed?.(f);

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
    for (const { tablename } of (await f.db.c.query('SELECT tablename FROM pg_tables WHERE schemaname=$1 AND tablename<>\'ProviderApproval\'', [f.db.schema])).rows) await f.db.c.query(`ALTER TABLE "${tablename}" ENABLE TRIGGER guard_admit`);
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
    return { ...f, roleUrl: url.toString(), runtime, a, b, role, guard, job, key, seller, buyer, buyerSession, allowAutoTransfer, close };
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
    expect(await f.buyer.confirm({ reservation_id: reservationId, expected_version: 0, confirmed_quantity: 3, confirmed_unit_price_cents: "150", idempotency_key: "confirm-1" })).toEqual(confirmed);
    await expect(f.buyer.confirm({ reservation_id: reservationId, expected_version: 0, confirmed_quantity: 3, confirmed_unit_price_cents: "150", idempotency_key: "confirm-new" })).rejects.toThrow("DEAL_CHANGED");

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
    expect(await f.seller.cancel({ reservation_id: reservationId, expected_version: 0, idempotency_key: "cancel-1" })).toEqual(cancelled);
    await expect(f.seller.cancel({ reservation_id: reservationId, expected_version: 0, idempotency_key: "cancel-new" })).rejects.toThrow("DEAL_CHANGED");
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
    const third = await f.seller.previewAdjust({ reservation_id: f.ids.reservation, quantity: 4, expected_reservation_version: 2, expected_stock_version: 2 });
    expect((await f.seller.adjust({ preview_token: third.preview_token, idempotency_key: "third" })).current.version).toBe(3);
    expect((await f.a.query('SELECT event_ordinal FROM "Outbox" WHERE event_type=\'Adjusted\' ORDER BY event_ordinal')).rows).toEqual([{ event_ordinal: 1 }, { event_ordinal: 2 }, { event_ordinal: 3 }]);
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

it("COST_CORRECTION preserves other lot prices across every affected pending deal", async () => {
  const second = randomUUID(), otherBuyer=randomUUID();
  const f = await dealsFixture(3, async f => {
    await f.db.c.query('INSERT INTO "User"(id) VALUES ($1)',[otherBuyer]);
    await f.db.c.query('ALTER TABLE "Reservation" DISABLE TRIGGER stable_reservation');
    await f.db.c.query('UPDATE "Reservation" SET buyer_id=$1 WHERE id=$2',[otherBuyer,f.ids.reservation]);
    await f.db.c.query('ALTER TABLE "Reservation" ENABLE TRIGGER stable_reservation');
    await f.db.c.query('INSERT INTO "Lot"(id,user_id,variant_id,condition,quantity,unit_cost_cents,cost_provenance,acquired_at,fifo_tie_id) VALUES ($1,$2,$3,\'NM\',2,200,\'RECORDED\',now()+interval \'1 hour\',$1)', [second,f.ids.seller,f.ids.variant]);
    await f.db.c.query('UPDATE "Lot" SET quantity=4 WHERE id=$1', [f.ids.lot]);
  });
  try {
    const p = await f.seller.previewReserve({ listing_id: f.ids.listing, buyer_id: f.ids.buyer, quantity: 3, agreed_unit_price_cents: "150", expected_listing_version: 0, expected_stock_version: 0 });
    expect(p.effective_cost_total_cents).toBe("400");
    const reserved = await f.seller.reserve({ preview_token: p.preview_token, idempotency_key: "multi" });
    const cost = { unit_cost: { amount_cents: "120", currency: "USD" as const }, cost_provenance: "RECORDED" as const };
    const preview = await f.seller.previewCostCorrection({ lot_id: f.ids.lot, cost, reason: "invoice", expected_stock_version: 1, expected_lot_version: 0, expected_cost_version: 0 });
    expect(preview.affected.find(a => a.reservation_id === reserved.current.reservation_id)).toMatchObject({ before_cost_total_cents: "400", after_cost_total_cents: "440" });
    const request = { lot_id: f.ids.lot, cost, reason: "invoice", expected_stock_version: 1, expected_lot_version: 0, expected_cost_version: 0, preview_token: preview.preview_token, idempotency_key: "cost-multi" };
    const result = await f.seller.costCorrection(request);
    expect(result.current).toEqual({ lot_id: f.ids.lot, before: { unit_cost: { amount_cents: "100", currency: "USD" }, cost_provenance: "RECORDED" }, after: cost, cost_version: 1, affected_revisions: 2 });
    expect((await f.a.query('SELECT buyer_id,version FROM "Reservation" ORDER BY buyer_id')).rows).toEqual([{buyer_id:otherBuyer,version:1},{buyer_id:f.ids.buyer,version:1}].sort((a,b)=>a.buyer_id.localeCompare(b.buyer_id)));
    expect(await f.seller.costCorrection(request)).toEqual(result);
    const allocations = (await f.a.query('SELECT a.lot_id,a.quantity,a.source_unit_cost_cents::text cost,a.lot_cost_version FROM "ReservationAllocation" a JOIN "Reservation" r ON r.current_revision_id=a.revision_id WHERE r.id=$1 ORDER BY a.ordinal', [reserved.current.reservation_id])).rows;
    expect(allocations).toEqual([{ lot_id: f.ids.lot, quantity: 2, cost: "120", lot_cost_version: 1 }, { lot_id: second, quantity: 1, cost: "200", lot_cost_version: 0 }]);
    await f.buyer.confirm({ reservation_id: reserved.current.reservation_id, expected_version: 1, confirmed_quantity: 3, confirmed_unit_price_cents: "150", idempotency_key: "corrected-confirm" });
    expect((await f.a.query('SELECT proceeds_cents::text p,cost_cents::text c,gross_cents::text g FROM "LedgerEntry"')).rows).toEqual([{ p: "450", c: "440", g: "10" }]);
    expect((await f.a.query('SELECT effective_cost_total_cents::text cost FROM "ReservationRevision" WHERE id=$1', [reserved.current.current_revision.revision_id])).rows).toEqual([{ cost: "400" }]);
  } finally { await f.close(); }
});

it("FINANCIAL_CORRECTION projects its persisted audit and retry without stock replay", async () => {
  const f = await dealsFixture();
  try {
    const p = await f.seller.previewReserve({ listing_id: f.ids.listing, buyer_id: f.ids.buyer, quantity: 3, agreed_unit_price_cents: "150", expected_listing_version: 0, expected_stock_version: 0 });
    const r = await f.seller.reserve({ preview_token: p.preview_token, idempotency_key: "financial-reserve" });
    await f.buyer.confirm({ reservation_id: r.current.reservation_id, expected_version: 0, confirmed_quantity: 3, confirmed_unit_price_cents: "150", idempotency_key: "financial-confirm" });
    const ledger = (await f.a.query('SELECT id FROM "LedgerEntry"')).rows[0].id as string;
    const snapshot = async () => (await f.a.query('SELECT (SELECT jsonb_agg(to_jsonb(l) ORDER BY id) FROM "Lot" l) lots,(SELECT jsonb_agg(to_jsonb(s) ORDER BY user_id,variant_id) FROM "StockVersion" s) stock,(SELECT count(*)::int FROM "Transfer") transfers')).rows;
    const before = await snapshot();
    const request = { ledger_entry_id: ledger, after: { proceeds_cents: "480", cost_cents: "300", gross_cents: "180" }, reason: "invoice", idempotency_key: "financial" };
    const result = await f.seller.financialCorrection(request);
    const audit = (await f.a.query('SELECT ledger_entry_id,before,after,to_char(created_at AT TIME ZONE \'UTC\',\'YYYY-MM-DD"T"HH24:MI:SS.US"Z"\') created_at FROM "FinancialCorrection" WHERE id=$1', [result.receipt_id])).rows[0];
    expect(result.current.before).toEqual({ proceeds_cents: "450", cost_cents: "300", gross_cents: "150" });
    expect(result.current).toEqual(audit);
    await f.seller.financialCorrection({ ...request, after: { proceeds_cents: "500", cost_cents: "300", gross_cents: "200" }, idempotency_key: "later" });
    expect(await f.seller.financialCorrection(request)).toEqual(result);
    expect(await snapshot()).toEqual(before);
    expect((await f.a.query('SELECT count(*)::int n FROM "FinancialCorrection"')).rows[0].n).toBe(2);
  } finally { await f.close(); }
});

it("due worker alone completes due reservations exactly once and restart is inert", async () => {
  const f = await dealsFixture();
  try {
    expect(await runDueTransfers(f.runtime)).toEqual({ scanned: 0, claimed: 0, completed: 0, already_terminal: 0, failed: 0 });
    await f.db.c.query('ALTER TABLE "Reservation" DISABLE TRIGGER guard_admit');
    await f.db.c.query('ALTER TABLE "Reservation" DISABLE TRIGGER stable_reservation');
    await f.db.c.query('UPDATE "Reservation" SET sold_at=now()-interval \'721 hours\',due_at=now()-interval \'1 hour\' WHERE id=$1', [f.ids.reservation]);
    await f.db.c.query('ALTER TABLE "Reservation" ENABLE TRIGGER stable_reservation');
    await f.db.c.query('ALTER TABLE "Reservation" ENABLE TRIGGER guard_admit');
    expect(await runDueTransfers(f.runtime)).toEqual({ scanned: 1, claimed: 1, completed: 1, already_terminal: 0, failed: 0 });
    expect(await runDueTransfers(f.runtime)).toEqual({ scanned: 0, claimed: 0, completed: 0, already_terminal: 0, failed: 0 });
    expect((await f.a.query('SELECT quantity FROM "Lot" WHERE id=$1', [f.ids.lot])).rows).toEqual([{ quantity: 3 }]);
    expect((await f.a.query('SELECT completed_cause FROM "Reservation" WHERE id=$1', [f.ids.reservation])).rows).toEqual([{ completed_cause: "DUE_TRANSFER" }]);
  } finally { await f.close(); }
});

it("persisted E1 then E3 FIFO lifecycle conserves stock, exact cents, provenance and buyer lots", async () => {
  const f = await dealsFixture(0, async f => {
    await f.db.c.query('TRUNCATE "Lot","Reservation","Listing","MutationReceipt" CASCADE');
    for (const [i, quantity, cost, provenance] of [[0,2,1000,"RECORDED"],[1,3,2000,"RECORDED"],[2,1,null,"UNKNOWN"],[3,1,0,"RECORDED_ZERO"]] as const) {
      const id = randomUUID();
      await f.db.c.query('INSERT INTO "Lot"(id,user_id,variant_id,condition,quantity,unit_cost_cents,cost_provenance,acquired_at,fifo_tie_id) VALUES ($1,$2,$3,\'NM\',$4,$5,$6,now()+$7::int*interval \'1 second\',$1)', [id,f.ids.seller,f.ids.variant,quantity,cost,provenance,i]);
    }
    await f.db.c.query('INSERT INTO "Listing"(id,seller_id,variant_id,condition,quantity,unit_price_cents,status) VALUES ($1,$2,$3,\'NM\',3,2500,\'ACTIVE\')', [f.ids.listing,f.ids.seller,f.ids.variant]);
    await f.db.c.query('INSERT INTO "PricePoint"(id,variant_id,source,currency,quote_type,source_scope,value_cents,as_of) VALUES ($1,$2,\'SCRYFALL\',\'USD\',\'USD\',\'FINISH\',1500,now())', [randomUUID(),f.ids.variant]);
  });
  try {
    await f.db.c.query(`GRANT SELECT ON "PricePoint" TO "${f.role}"`);
    const value = new InventoryValuationReader(f.runtime,{ user_id: f.ids.seller,session_id:f.session },{ MTG:{ SCRYFALL:{ enabled:true,rights:"VERIFIED" } } });
    expect((await value.read()).current_value?.amount_cents).toBe("10500");
    const p = await f.seller.previewReserve({ listing_id:f.ids.listing,buyer_id:f.ids.buyer,quantity:3,agreed_unit_price_cents:"2500",expected_listing_version:0,expected_stock_version:0 });
    const r = await f.seller.reserve({ preview_token:p.preview_token,idempotency_key:"e1" });
    expect((await value.read()).current_value?.amount_cents).toBe("10500");
    await f.buyer.confirm({ reservation_id:r.current.reservation_id,expected_version:0,confirmed_quantity:3,confirmed_unit_price_cents:"2500",idempotency_key:"e1-confirm" });
    expect((await value.read()).current_value?.amount_cents).toBe("6000");
    expect((await f.a.query('SELECT quantity,unit_cost_cents::text cost,cost_provenance FROM "Lot" WHERE user_id=$1 AND quantity>0 ORDER BY acquired_at', [f.ids.seller])).rows).toEqual([{ quantity:2,cost:"2000",cost_provenance:"RECORDED" },{ quantity:1,cost:null,cost_provenance:"UNKNOWN" },{ quantity:1,cost:"0",cost_provenance:"RECORDED_ZERO" }]);
    const listing = randomUUID();
    // Migrator-only next listing fixture; both sales themselves use production services.
    await f.db.c.query('ALTER TABLE "Listing" DISABLE TRIGGER guard_admit');
    await f.db.c.query('INSERT INTO "Listing"(id,seller_id,variant_id,condition,quantity,unit_price_cents,status) VALUES ($1,$2,$3,\'NM\',4,1500,\'ACTIVE\')',[listing,f.ids.seller,f.ids.variant]);
    await f.db.c.query('ALTER TABLE "Listing" ENABLE TRIGGER guard_admit');
    const p3 = await f.seller.previewReserve({ listing_id:listing,buyer_id:f.ids.buyer,quantity:4,agreed_unit_price_cents:"1500",expected_listing_version:0,expected_stock_version:2 });
    expect(p3).toMatchObject({ recorded_quantity:3,defaulted_quantity:1,effective_cost_total_cents:"4000" });
    const r3 = await f.seller.reserve({ preview_token:p3.preview_token,idempotency_key:"e3" });
    const confirm = { reservation_id:r3.current.reservation_id,expected_version:0,confirmed_quantity:4,confirmed_unit_price_cents:"1500",idempotency_key:"e3-confirm" };
    const done = await f.buyer.confirm(confirm);
    expect(await f.buyer.confirm(confirm)).toEqual(done);
    expect((await f.a.query('SELECT proceeds_cents::text p,cost_cents::text c,gross_cents::text g FROM "LedgerEntry" ORDER BY proceeds_cents DESC')).rows).toEqual([{p:"7500",c:"4000",g:"3500"},{p:"6000",c:"4000",g:"2000"}]);
    expect((await f.a.query('SELECT a.quantity,a.source_unit_cost_cents::text cost,a.defaulted FROM "SaleAllocation" a JOIN "Transfer" t ON t.id=a.transfer_id WHERE t.reservation_id=$1 ORDER BY cost NULLS LAST',[r3.current.reservation_id])).rows).toEqual([{quantity:1,cost:"0",defaulted:false},{quantity:2,cost:"2000",defaulted:false},{quantity:1,cost:null,defaulted:true}]);
    expect((await f.a.query('SELECT quantity,unit_cost_cents::text cost FROM "Lot" WHERE user_id=$1 ORDER BY quantity',[f.ids.buyer])).rows).toEqual([{quantity:3,cost:"2500"},{quantity:4,cost:"1500"}]);
    expect((await value.read()).total_quantity).toBe(0);
  } finally { await f.close(); }
});

it("persisted E6 UNKNOWN 1000 -> pending500 -> complete500 leaves market40000 and gross25000", async () => {
  const f = await dealsFixture(0, async f => {
    await f.db.c.query('TRUNCATE "Lot","Reservation","Listing","MutationReceipt" CASCADE');
    await f.db.c.query('INSERT INTO "Lot"(id,user_id,variant_id,condition,quantity,unit_cost_cents,cost_provenance,acquired_at,fifo_tie_id) VALUES ($1,$2,$3,\'NM\',1000,NULL,\'UNKNOWN\',now(),$1)',[f.ids.lot,f.ids.seller,f.ids.variant]);
    await f.db.c.query('INSERT INTO "Listing"(id,seller_id,variant_id,condition,quantity,unit_price_cents,status) VALUES ($1,$2,$3,\'NM\',500,50,\'ACTIVE\')',[f.ids.listing,f.ids.seller,f.ids.variant]);
    await f.db.c.query('INSERT INTO "PricePoint"(id,variant_id,source,currency,quote_type,source_scope,value_cents,as_of) VALUES ($1,$2,\'SCRYFALL\',\'USD\',\'USD\',\'FINISH\',80,now())',[randomUUID(),f.ids.variant]);
  });
  try {
    await f.db.c.query(`GRANT SELECT ON "PricePoint" TO "${f.role}"`);
    const value = new InventoryValuationReader(f.runtime,{user_id:f.ids.seller,session_id:f.session},{MTG:{SCRYFALL:{enabled:true,rights:"VERIFIED"}}});
    expect((await value.read()).current_value?.amount_cents).toBe("80000");
    const p = await f.seller.previewReserve({listing_id:f.ids.listing,buyer_id:f.ids.buyer,quantity:500,agreed_unit_price_cents:"50",expected_listing_version:0,expected_stock_version:0});
    const r = await f.seller.reserve({preview_token:p.preview_token,idempotency_key:"e6"});
    expect((await value.read()).current_value?.amount_cents).toBe("80000");
    const request = {reservation_id:r.current.reservation_id,expected_version:0,confirmed_quantity:500,confirmed_unit_price_cents:"50",idempotency_key:"e6-confirm"};
    const done = await f.buyer.confirm(request);
    expect(await f.buyer.confirm(request)).toEqual(done);
    expect((await value.read()).current_value?.amount_cents).toBe("40000");
    expect((await f.a.query('SELECT proceeds_cents::text p,cost_cents::text c,gross_cents::text g FROM "LedgerEntry"')).rows).toEqual([{p:"25000",c:"0",g:"25000"}]);
    expect((await f.a.query('SELECT quantity,defaulted,cost_provenance FROM "SaleAllocation"')).rows).toEqual([{quantity:500,defaulted:true,cost_provenance:"UNKNOWN"}]);
    expect((await f.a.query('SELECT quantity,unit_cost_cents::text cost,cost_provenance FROM "Lot" WHERE user_id=$1',[f.ids.buyer])).rows).toEqual([{quantity:500,cost:"50",cost_provenance:"RECORDED"}]);
  } finally { await f.close(); }
});

it("cost UNKNOWN and explicit zero stay distinct; stale stock/refused actors leave no audit", async () => {
  const f = await dealsFixture(0);
  try {
    const cost = {unit_cost:null,cost_provenance:"UNKNOWN" as const};
    const base = {lot_id:f.ids.lot,cost,reason:"unknown source",expected_stock_version:0,expected_lot_version:0,expected_cost_version:0};
    await expect(f.buyer.previewCostCorrection(base)).rejects.toThrow("NOT_FOUND");
    const preview=await f.seller.previewCostCorrection(base);
    const request={...base,preview_token:preview.preview_token,idempotency_key:"to-unknown"};
    await expect(f.seller.costCorrection({...request,expected_stock_version:1})).rejects.toThrow("PREVIEW_STALE");
    const unknown=await f.seller.costCorrection(request);
    expect(unknown.current.after).toEqual(cost);
    expect((await f.seller.statusSeller(f.ids.reservation)).current_revision).toMatchObject({recorded_quantity:0,defaulted_quantity:2,effective_cost_total_cents:"0"});
    const zero={unit_cost:{amount_cents:"0",currency:"USD" as const},cost_provenance:"RECORDED_ZERO" as const};
    const next={...base,cost:zero,expected_stock_version:1,expected_cost_version:1};
    const p=await f.seller.previewCostCorrection(next);
    const accepted=await f.seller.costCorrection({...next,preview_token:p.preview_token,idempotency_key:"to-zero"});
    expect(accepted.current).toMatchObject({before:cost,after:zero,cost_version:2});
    expect((await f.seller.statusSeller(f.ids.reservation)).current_revision).toMatchObject({recorded_quantity:2,defaulted_quantity:0,effective_cost_total_cents:"0"});
    expect(await f.seller.costCorrection(request)).toEqual(unknown);
    await f.db.c.query('ALTER TABLE "Session" DISABLE TRIGGER guard_admit');
    await f.db.c.query('UPDATE "Session" SET revoked_at=now() WHERE id=$1',[f.session]);
    await f.db.c.query('ALTER TABLE "Session" ENABLE TRIGGER guard_admit');
    await expect(f.seller.costCorrection(request)).rejects.toThrow("FORBIDDEN");
    expect((await f.a.query('SELECT count(*)::int n FROM "CostCorrection"')).rows[0].n).toBe(2);
  } finally {await f.close();}
});

it.each(['adjust','cost','financial'] as const)('production %s refuses foreign owner, mismatched session, revoked/disabled actor without effects',async method => {
  const f=await dealsFixture(0);
  try {
    const ap=await f.seller.previewAdjust({reservation_id:f.ids.reservation,quantity:1,expected_reservation_version:0,expected_stock_version:0});
    const cb={lot_id:f.ids.lot,cost:{unit_cost:{amount_cents:"120",currency:"USD" as const},cost_provenance:"RECORDED" as const},reason:"invoice",expected_stock_version:0,expected_lot_version:0,expected_cost_version:0};
    const cp=await f.seller.previewCostCorrection(cb);
    let ledger=randomUUID();
    if(method==="financial") {
      // Pending stock has no completed ledger to correct.
      await expect(f.seller.financialCorrection({ledger_entry_id:ledger,after:{proceeds_cents:"300",cost_cents:"200",gross_cents:"100"},reason:"invoice",idempotency_key:"missing"})).rejects.toThrow("NOT_FOUND");
      await f.buyer.confirm({reservation_id:f.ids.reservation,expected_version:0,confirmed_quantity:2,confirmed_unit_price_cents:"150",idempotency_key:"prepare-fin"});
      ledger=(await f.a.query('SELECT id FROM "LedgerEntry"')).rows[0].id;
    }
    const invoke=(s:DealsService)=>method==="adjust"?s.adjust({preview_token:ap.preview_token,idempotency_key:"deny"}):method==="cost"?s.costCorrection({...cb,preview_token:cp.preview_token,idempotency_key:"deny"}):s.financialCorrection({ledger_entry_id:ledger,after:{proceeds_cents:"320",cost_cents:"200",gross_cents:"120"},reason:"invoice",idempotency_key:"deny"});
    const snapshot=async()=>Object.fromEntries(await Promise.all(["Lot","StockVersion","Reservation","ReservationRevision","ReservationAllocation","CostCorrection","FinancialCorrection","Transfer","LedgerEntry","Outbox","MutationReceipt"].map(async table=>[table,(await f.a.query(`SELECT * FROM "${table}" ORDER BY 1`)).rows])));
    const before=await snapshot();
    // A stolen signed preview is owner-bound before discovery. Financial input
    // has no preview, so its foreign ledger is hidden as NOT_FOUND instead.
    await expect(invoke(f.buyer)).rejects.toThrow(method==="financial"?"NOT_FOUND":"FORBIDDEN");
    if(method==="cost")await expect(f.buyer.previewCostCorrection(cb)).rejects.toThrow("NOT_FOUND");
    await expect(invoke(new DealsService(f.runtime,{user_id:f.ids.seller,session_id:f.buyerSession},f.key))).rejects.toThrow();
    await f.db.c.query('ALTER TABLE "Session" DISABLE TRIGGER guard_admit');
    await f.db.c.query('UPDATE "Session" SET revoked_at=now() WHERE id=$1',[f.session]);
    await f.db.c.query('ALTER TABLE "Session" ENABLE TRIGGER guard_admit');
    await expect(invoke(f.seller)).rejects.toThrow();
    await f.db.c.query('ALTER TABLE "Session" DISABLE TRIGGER guard_admit');
    await f.db.c.query('UPDATE "Session" SET revoked_at=NULL WHERE id=$1',[f.session]);
    await f.db.c.query('ALTER TABLE "Session" ENABLE TRIGGER guard_admit');
    await f.db.c.query('ALTER TABLE "User" DISABLE TRIGGER guard_admit');
    await f.db.c.query('UPDATE "User" SET disabled_at=now() WHERE id=$1',[f.ids.seller]);
    await f.db.c.query('ALTER TABLE "User" ENABLE TRIGGER guard_admit');
    await expect(invoke(f.seller)).rejects.toThrow();
    expect(await snapshot()).toEqual(before);
  } finally {await f.close();}
});

it.each(['adjust','cost'] as const)('production %s rejects a preview whose pending target completed, with no correction/audit residue',async method => {
  const f=await dealsFixture(0);
  try {
    const ap=await f.seller.previewAdjust({reservation_id:f.ids.reservation,quantity:1,expected_reservation_version:0,expected_stock_version:0});
    const cb={lot_id:f.ids.lot,cost:{unit_cost:{amount_cents:"120",currency:"USD" as const},cost_provenance:"RECORDED" as const},reason:"invoice",expected_stock_version:0,expected_lot_version:0,expected_cost_version:0};
    const cp=await f.seller.previewCostCorrection(cb);
    await f.buyer.confirm({reservation_id:f.ids.reservation,expected_version:0,confirmed_quantity:2,confirmed_unit_price_cents:"150",idempotency_key:"terminal"});
    const before=(await f.a.query('SELECT * FROM "Lot" ORDER BY id')).rows;
    await expect(method==="adjust"?f.seller.adjust({preview_token:ap.preview_token,idempotency_key:"wrong-state"}):f.seller.costCorrection({...cb,preview_token:cp.preview_token,idempotency_key:"wrong-state"})).rejects.toThrow();
    expect((await f.a.query('SELECT * FROM "Lot" ORDER BY id')).rows).toEqual(before);
    for(const table of ["CostCorrection","FinancialCorrection"])expect((await f.a.query(`SELECT count(*)::int n FROM "${table}"`)).rows[0].n).toBe(0);
    expect((await f.a.query('SELECT count(*)::int n FROM "MutationReceipt" WHERE client_key=\'wrong-state\'')).rows[0].n).toBe(0);
    expect((await f.a.query('SELECT count(*)::int n FROM "ReservationRevision"')).rows[0].n).toBe(1);
  } finally {await f.close();}
});

it('due threshold refuses future clock and consumes current adjusted/corrected revision once due',async () => {
  const f=await dealsFixture(0);
  try {
    const ap=await f.seller.previewAdjust({reservation_id:f.ids.reservation,quantity:1,expected_reservation_version:0,expected_stock_version:0});
    await f.seller.adjust({preview_token:ap.preview_token,idempotency_key:"due-adjust"});
    const base={lot_id:f.ids.lot,cost:{unit_cost:{amount_cents:"120",currency:"USD" as const},cost_provenance:"RECORDED" as const},reason:"invoice",expected_stock_version:1,expected_lot_version:0,expected_cost_version:0};
    const cp=await f.seller.previewCostCorrection(base);
    await f.seller.costCorrection({...base,preview_token:cp.preview_token,idempotency_key:"due-cost"});
    const accepted=(await f.a.query('SELECT current_revision_id,sold_at,due_at FROM "Reservation"')).rows[0];
    expect(await runDueTransfers(f.runtime)).toEqual({scanned:0,claimed:0,completed:0,already_terminal:0,failed:0});
    expect((await f.a.query('SELECT count(*)::int n FROM "WorkerJob"')).rows[0].n).toBe(0);
    await f.db.c.query('ALTER TABLE "Reservation" DISABLE TRIGGER guard_admit');
    await f.db.c.query('ALTER TABLE "Reservation" DISABLE TRIGGER stable_reservation');
    // Set exactly to the database clock, not a JS timer or an injected result.
    await f.db.c.query('UPDATE "Reservation" SET due_at=statement_timestamp(),sold_at=statement_timestamp()-interval \'720 hours\' WHERE id=$1',[f.ids.reservation]);
    await f.db.c.query('ALTER TABLE "Reservation" ENABLE TRIGGER stable_reservation');
    await f.db.c.query('ALTER TABLE "Reservation" ENABLE TRIGGER guard_admit');
    expect(await runDueTransfers(f.runtime)).toEqual({scanned:1,claimed:1,completed:1,already_terminal:0,failed:0});
    expect((await f.a.query('SELECT reservation_revision_id,quantity FROM "Transfer"')).rows).toEqual([{reservation_revision_id:accepted.current_revision_id,quantity:1}]);
    expect((await f.a.query('SELECT proceeds_cents::text,cost_cents::text,gross_cents::text FROM "LedgerEntry"')).rows).toEqual([{proceeds_cents:"150",cost_cents:"120",gross_cents:"30"}]);
    expect((await f.a.query('SELECT quantity FROM "Lot" WHERE id=$1',[f.ids.lot])).rows).toEqual([{quantity:4}]);
  } finally {await f.close();}
});

it.each([
  ['adjust','INSERT INTO "ReservationRevision"'],['adjust','INSERT INTO "ReservationAllocation"'],['adjust','UPDATE "Reservation"'],['adjust','UPDATE "StockVersion"'],['adjust','INSERT INTO "Outbox"'],['adjust','INSERT INTO "MutationReceipt"'],
  ['cost','INSERT INTO "CostCorrection"'],['cost','UPDATE "Lot"'],['cost','INSERT INTO "ReservationRevision"'],['cost','INSERT INTO "ReservationAllocation"'],['cost','UPDATE "Reservation"'],['cost','UPDATE "StockVersion"'],['cost','INSERT INTO "Outbox"'],['cost','INSERT INTO "MutationReceipt"'],
  ['financial','INSERT INTO "FinancialCorrection"'],['financial','INSERT INTO "Outbox"'],['financial','INSERT INTO "MutationReceipt"'],
] as const)('production %s correction rolls back after %s',async (method,needle) => {
  const f=await dealsFixture(0);
  try {
    if(method==="financial") await f.buyer.confirm({reservation_id:f.ids.reservation,expected_version:0,confirmed_quantity:2,confirmed_unit_price_cents:"150",idempotency_key:"setup"});
    const snapshot=async()=>Object.fromEntries(await Promise.all(["Lot","StockVersion","Reservation","ReservationRevision","ReservationAllocation","CostCorrection","FinancialCorrection","Transfer","SaleAllocation","LedgerEntry","Outbox","MutationReceipt"].map(async table=>[table,(await f.a.query(`SELECT * FROM "${table}" ORDER BY 1`)).rows])));
    const before=await snapshot(),injected=interruptAfter(f.runtime,needle);
    const service=new DealsService(injected.client,{user_id:f.ids.seller,session_id:f.session},f.key);
    let call:Promise<unknown>;
    if(method==="adjust") {
      const p=await f.seller.previewAdjust({reservation_id:f.ids.reservation,quantity:1,expected_reservation_version:0,expected_stock_version:0});
      call=service.adjust({preview_token:p.preview_token,idempotency_key:"fault-correction"});
    } else if(method==="cost") {
      const base={lot_id:f.ids.lot,cost:{unit_cost:{amount_cents:"120",currency:"USD" as const},cost_provenance:"RECORDED" as const},reason:"invoice",expected_stock_version:0,expected_lot_version:0,expected_cost_version:0};
      const p=await f.seller.previewCostCorrection(base);
      call=service.costCorrection({...base,preview_token:p.preview_token,idempotency_key:"fault-correction"});
    } else {
      const ledger=(await f.a.query('SELECT id FROM "LedgerEntry"')).rows[0].id;
      call=service.financialCorrection({ledger_entry_id:ledger,after:{proceeds_cents:"320",cost_cents:"200",gross_cents:"120"},reason:"invoice",idempotency_key:"fault-correction"});
    }
    await expect(call).rejects.toThrow("INJECTED_BOUNDARY");
    expect(injected.reached()).toBe(true);
    expect(await snapshot()).toEqual(before);
  } finally {await f.close();}
});

it('production confirm handles an actual deferred foreign-key COMMIT failure with no accepted effect',async () => {
  const f=await dealsFixture(0);
  let reached=false;
  try {
    // Test-only post-seal deferred dependency. It executes on the same client
    // after production seal; PostgreSQL, not a thrown stub, rejects COMMIT.
    await f.db.c.query('CREATE TABLE commit_probe(id uuid REFERENCES "User" DEFERRABLE INITIALLY DEFERRED)');
    await f.db.c.query(`GRANT INSERT ON commit_probe TO "${f.role}"`);
    const db=new Proxy(f.runtime,{get(target,property){
      if(property!=="$transaction") {const member=Reflect.get(target,property);return typeof member==="function"?member.bind(target):member;}
      return (callback:(tx:Tx)=>Promise<unknown>,options:object)=>target.$transaction(tx=>callback(new Proxy(tx,{get(t,p){
        const member=Reflect.get(t,p);
        if(p==="$queryRawUnsafe")return async (...args:unknown[])=>{
          const result=await member.apply(t,args);
          if(String(args[0]).includes('SELECT seal_write_v1(')) {
            await t.$executeRawUnsafe('SET CONSTRAINTS ALL DEFERRED');
            await t.$executeRawUnsafe('INSERT INTO commit_probe VALUES ($1::uuid)',randomUUID());
            reached=true;
          }
          return result;
        };
        return typeof member==="function"?member.bind(t):member;
      }})),options);
    }});
    const buyer=new DealsService(db,{user_id:f.ids.buyer,session_id:f.buyerSession},f.key);
    await expect(buyer.confirm({reservation_id:f.ids.reservation,expected_version:0,confirmed_quantity:2,confirmed_unit_price_cents:"150",idempotency_key:"commit-fk"})).rejects.toThrow();
    expect(reached).toBe(true);
    expect((await f.db.c.query('SELECT count(*)::int n FROM commit_probe')).rows[0].n).toBe(0);
    expect((await f.a.query('SELECT status,version FROM "Reservation"')).rows).toEqual([{status:"PENDING",version:0}]);
    expect((await f.a.query('SELECT quantity FROM "Lot" WHERE id=$1',[f.ids.lot])).rows).toEqual([{quantity:5}]);
    for(const table of ["Transfer","SaleAllocation","LedgerEntry","Outbox"])expect((await f.a.query(`SELECT count(*)::int n FROM "${table}"`)).rows[0].n).toBe(0);
    expect((await f.a.query('SELECT count(*)::int n FROM "MutationReceipt" WHERE client_key=\'commit-fk\'')).rows[0].n).toBe(0);
  } finally {await f.close();}
});

// Latch the real winner after lock acquisition; observe the other backend in
// pg_blocking_pids before allowing commit. No Promise timing is a winner proof.
function heldTransaction(db:PrismaClient,hold:boolean) {
  let release!:()=>void,ready!:(pid:number)=>void;
  const gate=new Promise<void>(r=>{release=r;});
  const entered=new Promise<number>(r=>{ready=r;});
  const client=new Proxy(db,{get(target,property){
    if(property!=="$transaction") {const member=Reflect.get(target,property);return typeof member==="function"?member.bind(target):member;}
    return (callback:(tx:Tx)=>Promise<unknown>,options:object)=>target.$transaction(async tx=>{
      const [backend]=await tx.$queryRawUnsafe<{pid:number}[]>('SELECT pg_backend_pid() pid');
      if(!hold) ready(backend!.pid);
      return callback(new Proxy(tx,{get(t,p){
        const member=Reflect.get(t,p);
        if(p==="$queryRawUnsafe") return async (...args:unknown[])=>{
          const result=await member.apply(t,args);
          if(hold && String(args[0]).includes('SELECT prepare_write_v1()')) {ready(backend!.pid);await gate;}
          return result;
        };
        return typeof member==="function"?member.bind(t):member;
      }}));
    },options);
  }});
  return {client,entered,release};
}

it.each(['cancel','adjust','cost','worker'] as const)('observed production confirm/%s race forces BOTH winner orders and exact loser rollback',async other => {
  // Separate fixtures ensure both winner directions actually execute.
  for(const confirmFirst of [true,false]) {
    const f=await dealsFixture(0),winner=heldTransaction(f.runtime,true),loser=heldTransaction(f.runtime,false);
    let first:Promise<unknown>|undefined,second:Promise<unknown>|undefined;
    try {
      if(other==="worker") {
        await f.db.c.query('ALTER TABLE "Reservation" DISABLE TRIGGER guard_admit');
        await f.db.c.query('ALTER TABLE "Reservation" DISABLE TRIGGER stable_reservation');
        await f.db.c.query('UPDATE "Reservation" SET sold_at=now()-interval \'721 hours\',due_at=now()-interval \'1 hour\'');
        await f.db.c.query('ALTER TABLE "Reservation" ENABLE TRIGGER stable_reservation');
        await f.db.c.query('ALTER TABLE "Reservation" ENABLE TRIGGER guard_admit');
      }
      const ap=await f.seller.previewAdjust({reservation_id:f.ids.reservation,quantity:1,expected_reservation_version:0,expected_stock_version:0});
      const cb={lot_id:f.ids.lot,cost:{unit_cost:{amount_cents:"120",currency:"USD" as const},cost_provenance:"RECORDED" as const},reason:"invoice",expected_stock_version:0,expected_lot_version:0,expected_cost_version:0};
      const cp=await f.seller.previewCostCorrection(cb);
      const run=(db:PrismaClient,confirm:boolean):Promise<unknown>=>{
        if(confirm) return new DealsService(db,{user_id:f.ids.buyer,session_id:f.buyerSession},f.key).confirm({reservation_id:f.ids.reservation,expected_version:0,confirmed_quantity:2,confirmed_unit_price_cents:"150",idempotency_key:"race-confirm"});
        const s=new DealsService(db,{user_id:f.ids.seller,session_id:f.session},f.key);
        if(other==="cancel") return s.cancel({reservation_id:f.ids.reservation,expected_version:0,idempotency_key:"race-cancel"});
        if(other==="adjust") return s.adjust({preview_token:ap.preview_token,idempotency_key:"race-adjust"});
        if(other==="cost") return s.costCorrection({...cb,preview_token:cp.preview_token,idempotency_key:"race-cost"});
        return runDueTransfers(db);
      };
      first=run(winner.client,confirmFirst);
      const firstResult=first.then(v=>({ok:true,value:v}),e=>({ok:false,value:e}));
      const winningPid=await winner.entered;
      second=run(loser.client,!confirmFirst);
      const secondResult=second.then(v=>({ok:true,value:v}),e=>({ok:false,value:e}));
      const losingPid=await loser.entered;
      let blocked=false;
      const until=Date.now()+1500;
      while(Date.now()<until) {
        blocked=(await f.db.c.query('SELECT $1::int=ANY(pg_blocking_pids($2::int)) blocked',[winningPid,losingPid])).rows[0].blocked;
        if(blocked)break;
        await new Promise(r=>setTimeout(r,10));
      }
      expect(blocked).toBe(true);
      winner.release();
      expect((await firstResult).ok).toBe(true);
      const lost=await secondResult;
      if(other==="worker" && confirmFirst) expect(lost).toMatchObject({ok:true,value:{completed:0,already_terminal:1,failed:0}});
      else {expect(lost.ok).toBe(false);expect(String(lost.value)).toMatch(/DEAL_CHANGED|PREVIEW_STALE|LOCK_PLAN_CHANGED/);}
      const completed=confirmFirst||other==="worker";
      expect((await f.a.query('SELECT count(*)::int n FROM "Transfer"')).rows[0].n).toBe(completed?1:0);
      expect((await f.a.query('SELECT count(*)::int n FROM "LedgerEntry"')).rows[0].n).toBe(completed?1:0);
      expect((await f.a.query('SELECT count(*)::int n FROM "MutationReceipt" WHERE id<>$1',[f.ids.receipt])).rows[0].n).toBe(1);
      expect((await f.a.query('SELECT count(*)::int n FROM "Outbox"')).rows[0].n).toBe(1);
      expect((await f.a.query('SELECT quantity FROM "Lot" WHERE id=$1',[f.ids.lot])).rows[0].quantity).toBe(completed?3:5);
      expect((await f.a.query('SELECT count(*)::int n FROM "CostCorrection"')).rows[0].n).toBe(!confirmFirst&&other==="cost"?1:0);
    } finally {winner.release();await Promise.allSettled([first,second]);await f.close();}
  }
});

it.each([false,true])('shared-lot production deliveries force buyer order reversed=%s without overpinning',async reversed => {
  const other=randomUUID();
  const f=await dealsFixture(3,async f=>{await f.db.c.query('INSERT INTO "User"(id) VALUES ($1)',[other]);});
  const winner=heldTransaction(f.runtime,true),loser=heldTransaction(f.runtime,false);
  let first:Promise<unknown>|undefined,second:Promise<unknown>|undefined;
  try {
    const requests=[];
    for(const buyer of [f.ids.buyer,other])requests.push(await f.seller.previewReserve({listing_id:f.ids.listing,buyer_id:buyer,quantity:3,agreed_unit_price_cents:"150",expected_listing_version:0,expected_stock_version:0}));
    if(reversed)requests.reverse();
    const service=(db:PrismaClient)=>new DealsService(db,{user_id:f.ids.seller,session_id:f.session},f.key);
    first=service(winner.client).reserve({preview_token:requests[0]!.preview_token,idempotency_key:"winner"});
    const firstResult=first.then(v=>({ok:true,value:v}),e=>({ok:false,value:e}));
    const winningPid=await winner.entered;
    second=service(loser.client).reserve({preview_token:requests[1]!.preview_token,idempotency_key:"loser"});
    const secondResult=second.then(v=>({ok:true,value:v}),e=>({ok:false,value:e}));
    const losingPid=await loser.entered;
    let blocked=false;
    const until=Date.now()+1500;
    while(Date.now()<until) {
      blocked=(await f.db.c.query('SELECT $1::int=ANY(pg_blocking_pids($2::int)) blocked',[winningPid,losingPid])).rows[0].blocked;
      if(blocked)break;
      await new Promise(r=>setTimeout(r,10));
    }
    expect(blocked).toBe(true);winner.release();
    expect((await firstResult).ok).toBe(true);
    const lost=await secondResult;expect(lost.ok).toBe(false);expect(String(lost.value)).toMatch(/PREVIEW_STALE/);
    expect((await f.a.query('SELECT sum(a.quantity)::int pinned FROM "ReservationAllocation" a JOIN "Reservation" r ON r.current_revision_id=a.revision_id WHERE r.status=\'PENDING\'')).rows).toEqual([{pinned:5}]);
    expect((await f.a.query('SELECT quantity FROM "Lot" WHERE id=$1',[f.ids.lot])).rows).toEqual([{quantity:5}]);
    expect((await f.a.query('SELECT count(*)::int n FROM "MutationReceipt" WHERE client_key=\'loser\'')).rows[0].n).toBe(0);
    expect((await f.a.query('SELECT count(*)::int n FROM "Outbox"')).rows[0].n).toBe(1);
  } finally {winner.release();await Promise.allSettled([first,second]);await f.close();}
});

it.each(['seller','buyer'] as const)('observed production disable/%s cleanup barrier: the disabled subject blocks and only loses deterministically',async party => {
  const f=await dealsFixture(0);
  const winner=heldTransaction(f.runtime,true),loser=heldTransaction(f.runtime,false);
  let first:Promise<unknown>|undefined,second:Promise<unknown>|undefined;
  try {
    await f.db.c.query('ALTER TABLE "Reservation" DISABLE TRIGGER guard_admit');
    await f.db.c.query('ALTER TABLE "Reservation" DISABLE TRIGGER stable_reservation');
    await f.db.c.query('UPDATE "Reservation" SET sold_at=now()-interval \'721 hours\',due_at=now()-interval \'1 hour\' WHERE id=$1',[f.ids.reservation]);
    await f.db.c.query('ALTER TABLE "Reservation" ENABLE TRIGGER stable_reservation');
    await f.db.c.query('ALTER TABLE "Reservation" ENABLE TRIGGER guard_admit');
    await f.db.c.query('ALTER TABLE "User" DISABLE TRIGGER guard_admit');
    await f.db.c.query('UPDATE "User" SET disabled_at=clock_timestamp() WHERE id=$1',[f.ids[party]]);
    await f.db.c.query('ALTER TABLE "User" ENABLE TRIGGER guard_admit');
    await f.db.c.query(`INSERT INTO "${f.db.schema}_guard".command VALUES ($1,'DueDisabledCleanup.v1','DISABLE_CLEANUP',1)`,[f.role]);
    await f.db.c.query(`INSERT INTO "${f.db.schema}_jobs".subject_capability VALUES ($1,$2)`,[f.role,f.ids[party]]);
    const before=(await f.a.query('SELECT * FROM "ReservationAllocation"')).rows;
    first=runDueTransfers(winner.client);
    const firstResult=first.then(v=>({ok:true,value:v}),e=>({ok:false,value:e}));
    const winningPid=await winner.entered;
    second=runDueTransfers(loser.client);
    const secondResult=second.then(v=>({ok:true,value:v}),e=>({ok:false,value:e}));
    const losingPid=await loser.entered;
    let blocked=false;
    const until=Date.now()+1500;
    while(Date.now()<until) {
      blocked=(await f.db.c.query('SELECT $1::int=ANY(pg_blocking_pids($2::int)) blocked',[winningPid,losingPid])).rows[0].blocked;
      if(blocked)break;
      await new Promise(r=>setTimeout(r,10));
    }
    expect(blocked).toBe(true);winner.release();
    expect((await firstResult).ok).toBe(true);
    expect((await firstResult).value).toEqual({scanned:1,claimed:0,completed:0,already_terminal:1,failed:0});
    const lost=await secondResult;
    expect(lost).toMatchObject({ok:true,value:{completed:0,already_terminal:1,failed:0}});
    expect((await f.a.query('SELECT status,cancellation_reason FROM "Reservation" WHERE id=$1',[f.ids.reservation])).rows).toEqual([{status:"CANCELLED",cancellation_reason:"DISABLED_PARTY"}]);
    expect((await f.a.query('SELECT * FROM "ReservationAllocation"')).rows).toEqual(before);
    expect((await f.a.query('SELECT quantity FROM "Lot" WHERE id=$1',[f.ids.lot])).rows).toEqual([{quantity:5}]);
    expect((await f.a.query('SELECT count(*)::int n FROM "Transfer"')).rows[0].n).toBe(0);
    expect((await f.a.query('SELECT count(*)::int n FROM "Outbox"')).rows[0].n).toBe(1);
  } finally {winner.release();await Promise.allSettled([first,second]);await f.close();}
});

// Injection wraps the real checked-out transaction; every executed statement
// goes to Postgres, never a fabricated query result or alternate recipe.
function interruptAfter(db: PrismaClient, needle: string) {
  let reached=false;
  const client=new Proxy(db,{get(target,property) {
    if(property!=="$transaction") {const member=Reflect.get(target,property); return typeof member==="function"?member.bind(target):member;}
    return (callback:(tx:Tx)=>Promise<unknown>, options:object) => target.$transaction(tx => callback(new Proxy(tx,{get(t,p) {
      const member=Reflect.get(t,p);
      if((p==="$executeRawUnsafe" || p==="$queryRawUnsafe") && typeof member==="function") return async (...args:unknown[]) => {
        const result=await member.apply(t,args);
        if(!reached && String(args[0]).includes(needle)) {reached=true;throw new Error("INJECTED_BOUNDARY");}
        return result;
      };
      return typeof member==="function"?member.bind(t):member;
    }})),options);
  }});
  return {client,reached:()=>reached};
}

it.each(['SET status=\'PROCESSING\'','UPDATE "Lot" SET quantity','INSERT INTO "Transfer"','INSERT INTO "SaleAllocation"','INSERT INTO "LedgerEntry"','INSERT INTO "Lot"','SET status=\'COMPLETED\'','UPDATE "StockVersion"','INSERT INTO "Outbox"','INSERT INTO "MutationReceipt"'])('production confirm rollback after %s',async needle => {
  const f=await dealsFixture(0);
  try {
    const before=(await f.a.query('SELECT * FROM "Reservation" WHERE id=$1',[f.ids.reservation])).rows;
    const injected=interruptAfter(f.runtime,needle);
    const service=new DealsService(injected.client,{user_id:f.ids.buyer,session_id:f.buyerSession},f.key);
    await expect(service.confirm({reservation_id:f.ids.reservation,expected_version:0,confirmed_quantity:2,confirmed_unit_price_cents:"150",idempotency_key:"fault"})).rejects.toThrow("INJECTED_BOUNDARY");
    expect(injected.reached()).toBe(true);
    expect((await f.a.query('SELECT * FROM "Reservation" WHERE id=$1',[f.ids.reservation])).rows).toEqual(before);
    expect((await f.a.query('SELECT quantity FROM "Lot" WHERE id=$1',[f.ids.lot])).rows).toEqual([{quantity:5}]);
    for(const table of ["Transfer","SaleAllocation","LedgerEntry","Outbox"]) expect((await f.a.query(`SELECT count(*)::int n FROM "${table}"`)).rows[0].n).toBe(0);
    expect((await f.a.query('SELECT count(*)::int n FROM "MutationReceipt" WHERE command=\'DealConfirm.v1\'')).rows[0].n).toBe(0);
  } finally {await f.close();}
});

it('due worker rollback, retained lease and expired-lease restart use a fresh fenced owner',async () => {
  const f=await dealsFixture(0);
  try {
    await f.db.c.query('ALTER TABLE "Reservation" DISABLE TRIGGER guard_admit');
    await f.db.c.query('ALTER TABLE "Reservation" DISABLE TRIGGER stable_reservation');
    await f.db.c.query('UPDATE "Reservation" SET sold_at=now()-interval \'721 hours\',due_at=now()-interval \'1 hour\' WHERE id=$1',[f.ids.reservation]);
    await f.db.c.query('ALTER TABLE "Reservation" ENABLE TRIGGER stable_reservation');
    await f.db.c.query('ALTER TABLE "Reservation" ENABLE TRIGGER guard_admit');
    const injected=interruptAfter(f.runtime,'INSERT INTO "Transfer"');
    expect(await runDueTransfers(injected.client)).toEqual({scanned:1,claimed:1,completed:0,already_terminal:0,failed:1});
    expect(injected.reached()).toBe(true);
    expect((await f.a.query('SELECT count(*)::int n FROM "Transfer"')).rows[0].n).toBe(0);
    expect((await f.a.query('SELECT retries,last_error,cursor=\'failed:\'||run_id::text blocked,lease_until>clock_timestamp() backoff FROM "WorkerJob"')).rows).toEqual([{retries:1,last_error:"COMPLETION_FAILED",blocked:true,backoff:true}]);
    expect(await runDueTransfers(f.runtime)).toEqual({scanned:1,claimed:0,completed:0,already_terminal:0,failed:0});
    await f.db.c.query('ALTER TABLE "WorkerJob" DISABLE TRIGGER guard_admit');
    await f.db.c.query('UPDATE "WorkerJob" SET lease_until=clock_timestamp()-interval \'1 second\'');
    await f.db.c.query('ALTER TABLE "WorkerJob" ENABLE TRIGGER guard_admit');
    expect(await runDueTransfers(f.runtime)).toEqual({scanned:1,claimed:1,completed:1,already_terminal:0,failed:0});
    expect((await f.a.query('SELECT fence::text,attempts,accepted_count,cursor FROM "WorkerJob"')).rows).toEqual([{fence:"2",attempts:2,accepted_count:1,cursor:"done"}]);
    expect((await f.a.query('SELECT count(*)::int n FROM "Transfer"')).rows[0].n).toBe(1);
  } finally {await f.close();}
});

it('fenced job failure is redacted, idempotent, delayed, bounded and denies late success or foreign callers',async () => {
  const f=await dealsFixture(0);
  try {
    let claim=(await f.a.query('SELECT * FROM claim_job_v1(\'auto-transfer\',$1::text,60)',[f.ids.reservation])).rows[0];
    const record=(c=claim,reason="COMPLETION_FAILED") => f.a.query('SELECT record_job_failure_v1($1::uuid,$2::uuid,$3::bigint,$4::text)',[c.job_id,c.run_id,c.fence,reason]);
    await expect(record({...claim,run_id:randomUUID()})).rejects.toMatchObject({code:"42501"});
    await expect(record({...claim,fence:"999"})).rejects.toMatchObject({code:"42501"});
    await expect(record(claim,"secret invoice / SQL must never persist")).rejects.toMatchObject({code:"42501"});
    await f.db.c.query(`DELETE FROM "${f.db.schema}_jobs".capability WHERE source=$1`,[f.ids.reservation]);
    await expect(record()).rejects.toMatchObject({code:"42501"});
    await f.allowAutoTransfer(f.ids.reservation);
    for(let attempt=1;attempt<=5;attempt++) {
      await record();
      const state=(await f.a.query('SELECT *,extract(epoch FROM lease_until-clock_timestamp())::float8 delay FROM "WorkerJob"')).rows[0];
      expect(state.retries).toBe(attempt);
      expect(state.last_error).toBe("COMPLETION_FAILED");
      expect(state.delay).toBeGreaterThan(30*2**(attempt-1)-3);
      expect(state.delay).toBeLessThanOrEqual(30*2**(attempt-1)+15);
      const before=(await f.a.query('SELECT * FROM "WorkerJob"')).rows;
      await record();
      expect((await f.a.query('SELECT * FROM "WorkerJob"')).rows).toEqual(before);
      await expect(f.a.query('SELECT * FROM takeover_job_v1(\'auto-transfer\',$1::text,60)',[f.ids.reservation])).rejects.toMatchObject({code:"42501"});
      await expect(f.a.query('SELECT enter_worker_v1(\'DueTransfer.v1\',\'auto-transfer.v1\',$1,$2,$3,$4,$5,$6,$7,\'late\',$8,$9)',[claim.job_id,claim.run_id,claim.fence,f.ids.reservation,f.ids.seller,f.ids.buyer,f.ids.variant,"a".repeat(64),randomUUID()])).rejects.toMatchObject({code:"42501"});
      if(attempt<5) {
        await f.db.c.query('ALTER TABLE "WorkerJob" DISABLE TRIGGER guard_admit');
        await f.db.c.query('UPDATE "WorkerJob" SET lease_until=clock_timestamp()-interval \'1 second\'');
        await f.db.c.query('ALTER TABLE "WorkerJob" ENABLE TRIGGER guard_admit');
        const old=claim;
        claim=(await f.a.query('SELECT * FROM takeover_job_v1(\'auto-transfer\',$1::text,60)',[f.ids.reservation])).rows[0];
        await expect(record(old)).rejects.toMatchObject({code:"42501"});
      }
    }
    expect((await f.a.query('SELECT status,retries,attempts,quarantine_count,completed_at IS NOT NULL terminal FROM "WorkerJob"')).rows).toEqual([{status:"FAILED",retries:5,attempts:5,quarantine_count:1,terminal:true}]);
    expect((await f.a.query('SELECT count(*)::int n FROM "Transfer"')).rows[0].n).toBe(0);
    await expect(f.a.query('UPDATE "WorkerJob" SET last_error=\'forged\'')).rejects.toMatchObject({code:"42501"});
  } finally {await f.close();}
});

it('production due failures exhaust durably after five rolled-back attempts and restart cannot walk terminal state back',async () => {
  const f=await dealsFixture(0);
  try {
    await f.db.c.query('ALTER TABLE "Reservation" DISABLE TRIGGER guard_admit');
    await f.db.c.query('ALTER TABLE "Reservation" DISABLE TRIGGER stable_reservation');
    await f.db.c.query('UPDATE "Reservation" SET sold_at=now()-interval \'721 hours\',due_at=now()-interval \'1 hour\'');
    await f.db.c.query('ALTER TABLE "Reservation" ENABLE TRIGGER stable_reservation');
    await f.db.c.query('ALTER TABLE "Reservation" ENABLE TRIGGER guard_admit');
    for(let attempt=1;attempt<=5;attempt++) {
      const injected=interruptAfter(f.runtime,'INSERT INTO "Transfer"');
      expect(await runDueTransfers(injected.client)).toEqual({scanned:1,claimed:1,completed:0,already_terminal:0,failed:1});
      expect(injected.reached()).toBe(true);
      expect((await f.a.query('SELECT attempts,retries,last_error FROM "WorkerJob"')).rows).toEqual([{attempts:attempt,retries:attempt,last_error:"COMPLETION_FAILED"}]);
      if(attempt<5) {
        expect(await runDueTransfers(f.runtime)).toEqual({scanned:1,claimed:0,completed:0,already_terminal:0,failed:0});
        // Advance the disposable fixture through its persisted backoff; never
        // change the production lease/backoff policy to make a test finish.
        await f.db.c.query('ALTER TABLE "WorkerJob" DISABLE TRIGGER guard_admit');
        await f.db.c.query('UPDATE "WorkerJob" SET lease_until=clock_timestamp()-interval \'1 second\'');
        await f.db.c.query('ALTER TABLE "WorkerJob" ENABLE TRIGGER guard_admit');
      }
    }
    const terminal=(await f.a.query('SELECT * FROM "WorkerJob"')).rows;
    expect(terminal[0]).toMatchObject({status:"FAILED",quarantine_count:1,retries:5,attempts:5});
    expect(await runDueTransfers(f.runtime)).toEqual({scanned:1,claimed:0,completed:0,already_terminal:0,failed:0});
    expect((await f.a.query('SELECT * FROM "WorkerJob"')).rows).toEqual(terminal);
    expect((await f.a.query('SELECT status FROM "Reservation"')).rows).toEqual([{status:"PENDING"}]);
    expect((await f.a.query('SELECT quantity FROM "Lot" WHERE id=$1',[f.ids.lot])).rows).toEqual([{quantity:5}]);
    for(const table of ["Transfer","SaleAllocation","LedgerEntry","Outbox"])expect((await f.a.query(`SELECT count(*)::int n FROM "${table}"`)).rows[0].n).toBe(0);
  } finally {await f.close();}
});

it('job failure rejects an expired claim without changing job or domain state',async () => {
  const f=await dealsFixture(0);
  try {
    const claim=(await f.a.query('SELECT * FROM claim_job_v1(\'auto-transfer\',$1::text,1)',[f.ids.reservation])).rows[0];
    await f.a.query('SELECT pg_sleep(1.05)');
    const before=(await f.a.query('SELECT * FROM "WorkerJob"')).rows;
    await expect(f.a.query('SELECT record_job_failure_v1($1,$2,$3,\'COMPLETION_FAILED\')',[claim.job_id,claim.run_id,claim.fence])).rejects.toMatchObject({code:"42501"});
    expect((await f.a.query('SELECT * FROM "WorkerJob"')).rows).toEqual(before);
    expect((await f.a.query('SELECT count(*)::int n FROM "Transfer"')).rows[0].n).toBe(0);
  } finally {await f.close();}
});

it('due worker never starts a sixth automatic attempt',async () => {
  const f=await dealsFixture(0);
  try {
    await f.db.c.query('ALTER TABLE "Reservation" DISABLE TRIGGER guard_admit');
    await f.db.c.query('ALTER TABLE "Reservation" DISABLE TRIGGER stable_reservation');
    await f.db.c.query('UPDATE "Reservation" SET sold_at=now()-interval \'721 hours\',due_at=now()-interval \'1 hour\' WHERE id=$1',[f.ids.reservation]);
    await f.db.c.query('ALTER TABLE "Reservation" ENABLE TRIGGER stable_reservation');
    await f.db.c.query('ALTER TABLE "Reservation" ENABLE TRIGGER guard_admit');
    await f.a.query('SELECT * FROM claim_job_v1(\'auto-transfer\',$1::text,60)',[f.ids.reservation]);
    await f.db.c.query('ALTER TABLE "WorkerJob" DISABLE TRIGGER guard_admit');
    await f.db.c.query('UPDATE "WorkerJob" SET lease_until=clock_timestamp()-interval \'1 second\',attempts=5');
    await f.db.c.query('ALTER TABLE "WorkerJob" ENABLE TRIGGER guard_admit');
    expect(await runDueTransfers(f.runtime)).toEqual({scanned:1,claimed:0,completed:0,already_terminal:0,failed:1});
    expect((await f.a.query('SELECT attempts,fence::text FROM "WorkerJob"')).rows).toEqual([{attempts:5,fence:"1"}]);
    expect((await f.a.query('SELECT count(*)::int n FROM "Transfer"')).rows[0].n).toBe(0);
  } finally {await f.close();}
});

it.each(['seller','buyer'] as const)('due worker cleans up a disabled %s without transfer or stock replay',async party => {
  const f=await dealsFixture(0);
  try {
    await f.db.c.query('ALTER TABLE "Reservation" DISABLE TRIGGER guard_admit');
    await f.db.c.query('ALTER TABLE "Reservation" DISABLE TRIGGER stable_reservation');
    await f.db.c.query('UPDATE "Reservation" SET sold_at=now()-interval \'721 hours\',due_at=now()-interval \'1 hour\' WHERE id=$1',[f.ids.reservation]);
    await f.db.c.query('ALTER TABLE "Reservation" ENABLE TRIGGER stable_reservation');
    await f.db.c.query('ALTER TABLE "Reservation" ENABLE TRIGGER guard_admit');
    await f.db.c.query('ALTER TABLE "User" DISABLE TRIGGER guard_admit');
    await f.db.c.query('UPDATE "User" SET disabled_at=clock_timestamp() WHERE id=$1',[f.ids[party]]);
    await f.db.c.query('ALTER TABLE "User" ENABLE TRIGGER guard_admit');
    await f.db.c.query(`INSERT INTO "${f.db.schema}_guard".command VALUES ($1,'DueDisabledCleanup.v1','DISABLE_CLEANUP',1)`,[f.role]);
    await f.db.c.query(`INSERT INTO "${f.db.schema}_jobs".subject_capability VALUES ($1,$2)`,[f.role,f.ids[party]]);
    const before=(await f.a.query('SELECT * FROM "ReservationAllocation"')).rows;
    expect(await runDueTransfers(f.runtime)).toEqual({scanned:1,claimed:0,completed:0,already_terminal:1,failed:0});
    expect((await f.a.query('SELECT status,cancellation_reason FROM "Reservation" WHERE id=$1',[f.ids.reservation])).rows).toEqual([{status:"CANCELLED",cancellation_reason:"DISABLED_PARTY"}]);
    expect((await f.a.query('SELECT * FROM "ReservationAllocation"')).rows).toEqual(before);
    expect((await f.a.query('SELECT quantity FROM "Lot" WHERE id=$1',[f.ids.lot])).rows).toEqual([{quantity:5}]);
    expect((await f.a.query('SELECT count(*)::int n FROM "Transfer"')).rows[0].n).toBe(0);
    expect((await f.a.query('SELECT count(*)::int n FROM "ReservationAllocation" a JOIN "Reservation" r ON r.id=a.reservation_id WHERE r.status IN (\'PENDING\',\'PROCESSING\')')).rows[0].n).toBe(0);
    expect((await f.a.query('SELECT version FROM "StockVersion" WHERE user_id=$1',[f.ids.seller])).rows[0].version).toBe(1);
    expect(await runDueTransfers(f.runtime)).toEqual({scanned:0,claimed:0,completed:0,already_terminal:0,failed:0});
  } finally {await f.close();}
});

it.each([false,true])('production confirm recovers an actually lost COMMIT ACK, unavailable=%s',async unavailable => {
  const f=await dealsFixture(0);
  const proxy=await commitAckProxy(f.roleUrl);
  const db=new PrismaClient({adapter:new PrismaPg({connectionString:proxy.url,options:`-c search_path=${f.db.schema}`},{schema:f.db.schema})});
  try {
    const service=new DealsService(db,{user_id:f.ids.buyer,session_id:f.buyerSession},f.key);
    const request={reservation_id:f.ids.reservation,expected_version:0,confirmed_quantity:2,confirmed_unit_price_cents:"150",idempotency_key:"ack"};
    proxy.arm(unavailable);
    if(unavailable) await expect(service.confirm(request)).rejects.toThrow("UNKNOWN_COMMIT");
    else expect((await service.confirm(request)).current.status).toBe("COMPLETED");
    proxy.restore();
    const result=await service.confirm(request);
    expect(proxy.dropped()).toBe(1);
    expect(result.receipt_id).toBe((await f.a.query('SELECT id FROM "MutationReceipt" WHERE command=\'DealConfirm.v1\'')).rows[0].id);
    expect((await f.a.query('SELECT count(*)::int n FROM "Transfer"')).rows[0].n).toBe(1);
    expect((await f.a.query('SELECT quantity FROM "Lot" WHERE id=$1',[f.ids.lot])).rows).toEqual([{quantity:3}]);
  } finally {await db.$disconnect();await proxy.close();await f.close();}
});

it("real routes: cookie owner/buyer/unrelated/operator, errors, correction receipts and terminal privacy", async () => {
  const f = await dealsFixture(0);
  const prevDb = process.env.DATABASE_URL, prevKey = process.env.DEALS_PREVIEW_KEY;
  try {
    process.env.DATABASE_URL=f.roleUrl; process.env.DEALS_PREVIEW_KEY="07".repeat(32);
    await f.db.c.query(`ALTER ROLE "${f.role}" SET search_path TO "${f.db.schema}"`);
    for (const [token, operator] of [["unrelated",false],["operator",true]] as const) {
      const user=randomUUID();
      await f.db.c.query('ALTER TABLE "User" DISABLE TRIGGER guard_admit');
      await f.db.c.query('INSERT INTO "User"(id,operator) VALUES ($1,$2)',[user,operator]);
      await f.db.c.query('ALTER TABLE "User" ENABLE TRIGGER guard_admit');
      await f.db.c.query('ALTER TABLE "Session" DISABLE TRIGGER guard_admit');
      await f.db.c.query('INSERT INTO "Session" VALUES ($1,$2,$3,now()+interval \'1 hour\',NULL)',[randomUUID(),user,hashOpaqueToken(token)]);
      await f.db.c.query('ALTER TABLE "Session" ENABLE TRIGGER guard_admit');
    }
    const post = (body: unknown, token="deals-fixture-seller", origin="https://cardalog.test") => new Request("https://cardalog.test/api/transactions/x",{method:"POST",headers:{"content-type":"application/json",origin,...(token?{cookie:`cardalog_session=${token}`}:{})},body:JSON.stringify(body)});
    // Exercise the remaining thin reserve routes with real sessions as well.
    const reservePreview={listing_id:f.ids.listing,buyer_id:f.ids.buyer,quantity:1,agreed_unit_price_cents:"150",expected_listing_version:0,expected_stock_version:0};
    for(const token of ["deals-fixture-buyer","unrelated","operator"])expect((await reservePreviewRoute(post(reservePreview,token))).status).toBe(404);
    // Closed listing has no stock exposed; owner gets the domain refusal.
    expect((await reservePreviewRoute(post(reservePreview))).status).toBe(409);
    const get = (token:string) => new Request(`https://cardalog.test/api/transactions/status?reservation_id=${f.ids.reservation}`,{headers:token?{cookie:`cardalog_session=${token}`}:{}});
    for (const [token, expected] of [["",401],["unrelated",404],["operator",404],["deals-fixture-buyer",200],["deals-fixture-seller",200]] as const) {
      const res=await statusRoute(get(token)); expect(res.status).toBe(expected);
      expect(res.headers.get("cache-control")).toBe("private, no-store");
      const json=await res.json();
      if(token!=="deals-fixture-seller") expect(JSON.stringify(json)).not.toMatch(/current_revision|cost_provenance|lot_id|effective_cost_total/);
    }
    const ap={reservation_id:f.ids.reservation,quantity:1,expected_reservation_version:0,expected_stock_version:0};
    for(const handler of [reservePreviewRoute,reserveRoute,adjustPreviewRoute,adjustRoute,costRoute,financialRoute,confirmRoute,cancelRoute]) {
      expect((await handler(post({},""))).status).toBe(401);
      expect((await handler(post({},"deals-fixture-seller","https://hostile.test"))).status).toBe(403);
      expect((await handler(post({}))).status).toBe(422);
    }
    for(const token of ["deals-fixture-buyer","unrelated","operator"]) expect((await adjustPreviewRoute(post(ap,token))).status).toBe(403);
    const previewRes=await adjustPreviewRoute(post(ap)); expect(previewRes.status).toBe(200);
    const preview=(await previewRes.json()).data;
    const adjustRequest={preview_token:preview.preview_token,idempotency_key:"http-adjust"};
    for(const token of ["deals-fixture-buyer","unrelated","operator"]) expect((await adjustRoute(post(adjustRequest,token))).status).toBe(403);
    const adjusted=await adjustRoute(post(adjustRequest)); expect(adjusted.status).toBe(200);
    expect((await adjustRoute(post({...adjustRequest,idempotency_key:"stale"}))).status).toBe(409);
    const cost={unit_cost:{amount_cents:"120",currency:"USD"},cost_provenance:"RECORDED"};
    const cp={lot_id:f.ids.lot,cost,reason:"invoice",expected_stock_version:1,expected_lot_version:0,expected_cost_version:0};
    for(const token of ["deals-fixture-buyer","unrelated","operator"]) expect((await costRoute(post(cp,token))).status).toBe(404);
    const costPreview=await costRoute(post(cp)); expect(costPreview.status).toBe(200);
    const costRequest={...cp,preview_token:(await costPreview.json()).data.preview_token,idempotency_key:"http-cost"};
    const corrected=await costRoute(post(costRequest)); expect(corrected.status).toBe(200);
    expect((await corrected.json()).data.current).toMatchObject({cost_version:1,before:{unit_cost:{amount_cents:"100"}},after:{unit_cost:{amount_cents:"120"}}});
    expect((await costRoute(post({...costRequest,idempotency_key:"stale-cost"}))).status).toBe(409);
    const confirmRequest={reservation_id:f.ids.reservation,expected_version:2,confirmed_quantity:1,confirmed_unit_price_cents:"150",idempotency_key:"http-confirm"};
    for(const token of ["deals-fixture-seller","unrelated","operator"]) expect((await confirmRoute(post(confirmRequest,token))).status).toBe(403);
    const done=await confirmRoute(post(confirmRequest,"deals-fixture-buyer")); expect(done.status).toBe(200);
    const doneJson=await done.json();
    expect(await (await confirmRoute(post(confirmRequest,"deals-fixture-buyer"))).json()).toEqual(doneJson);
    expect(JSON.stringify(doneJson)).not.toMatch(/current_revision|cost_provenance|lot_id|effective_cost_total/);
    expect((await adjustPreviewRoute(post({...ap,expected_reservation_version:3,expected_stock_version:3}))).status).toBe(409);
    const ledger=(await f.a.query('SELECT id FROM "LedgerEntry"')).rows[0].id;
    const fin={ledger_entry_id:ledger,after:{proceeds_cents:"160",cost_cents:"120",gross_cents:"40"},reason:"invoice",idempotency_key:"http-fin"};
    for(const token of ["deals-fixture-buyer","unrelated","operator"]) expect((await financialRoute(post(fin,token))).status).toBe(404);
    const financial=await financialRoute(post(fin)); expect(financial.status).toBe(200);
    expect((await financial.json()).data.current.before).toEqual({proceeds_cents:"150",cost_cents:"120",gross_cents:"30"});
    const cancel={reservation_id:f.ids.reservation,expected_version:3,idempotency_key:"http-cancel"};
    expect((await cancelRoute(post(cancel))).status).toBe(409);
    for(const token of ["unrelated","operator"]) expect((await cancelRoute(post(cancel,token))).status).toBe(403);
    await f.db.c.query('ALTER TABLE "Session" DISABLE TRIGGER guard_admit');
    await f.db.c.query('UPDATE "Session" SET revoked_at=now() WHERE id=$1',[f.session]);
    await f.db.c.query('ALTER TABLE "Session" ENABLE TRIGGER guard_admit');
    expect((await financialRoute(post(fin))).status).toBe(401);
  } finally {
    if(prevDb===undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL=prevDb;
    if(prevKey===undefined) delete process.env.DEALS_PREVIEW_KEY; else process.env.DEALS_PREVIEW_KEY=prevKey;
    try { await getRuntime().db.$disconnect(); } catch { /* uninitialized runtime */ }
    await f.close();
  }
});
