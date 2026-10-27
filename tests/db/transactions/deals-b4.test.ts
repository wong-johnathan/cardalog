import { randomUUID } from "node:crypto";
import { expect, test, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { z } from "zod";
import { executeGuarded } from "../../../src/server/transactions/kernel";
import type { Tx } from "../../../src/server/transactions/locks";
import { runtimeFixture } from "./runtime-fixture";

// B4 deals engine: seller quantity adjustment, either-party cancel and audited
// financial correction. Proves the three fixed ADJUST/CANCEL/FINANCIAL_CORRECTION
// recipes against a disposable PostgreSQL cluster through the real kernel.

type AdjustPlan = {
  new_revision: string; prior_revision_no: number; new_quantity: number; price: string; condition: string;
  effective_cost_total_cents: string; recorded_quantity: number; defaulted_quantity: number;
  allocations: { allocation_id: string; lot_id: string; ordinal: number; quantity: number; source_unit_cost_cents: string | null;
    cost_provenance: string; effective_unit_cost_cents: string; defaulted: boolean; lot_cost_version: number; lot_version_at_accept: number }[];
};
const schema = z.strictObject({ value: z.number().int() });
const input = { value: 1 };

async function fixture() {
  const f = await runtimeFixture();
  // Seed already provides a PENDING reservation (qty 2, revision 1, one allocation)
  // with a 5-unit NM lot (2 pinned, 3 free). Register the three recipes + grants.
  const g = f.db.schema;
  await f.db.c.query(`INSERT INTO "${g}_guard".command VALUES ($1,'AdjustFixture.v1','ADJUST',1),($1,'CancelFixture.v1','CANCEL',1),($1,'FinancialFixture.v1','FINANCIAL_CORRECTION',1)`,[f.role]);
  await f.db.c.query(`GRANT INSERT ON "ReservationRevision","ReservationAllocation","FinancialCorrection" TO "${f.role}"`);
  await f.db.c.query(`GRANT SELECT ON "FinancialCorrection" TO "${f.role}"`);
  // Migrator-only terminal ledger seed for the financial-correction test.
  const ledger = randomUUID();
  await f.db.c.query('ALTER TABLE "LedgerEntry" DISABLE TRIGGER guard_admit');
  await f.db.c.query('INSERT INTO "LedgerEntry"(id,user_id,kind,variant_id,condition,quantity,proceeds_cents,cost_cents,gross_cents,reservation_id,transfer_id,evidence) VALUES ($1::uuid,$2::uuid,\'SALE\',$3::uuid,\'NM\',2,300,200,100,$4::uuid,NULL,\'{}\')',[ledger,f.ids.seller,f.ids.variant,f.ids.reservation]);
  await f.db.c.query('ALTER TABLE "LedgerEntry" ENABLE TRIGGER guard_admit');
  return { ...f, ledger };
}

function adjustDefinition(f: Awaited<ReturnType<typeof fixture>>, newQuantity: number, stockVersion: number, reservationVersion: number) {
  return {
    command: "AdjustFixture.v1", schema, identity: { kind: "USER" as const, user_id: f.ids.seller, session_id: f.session },
    discover: async () => ({ kind: "ADJUST" as const, seller: f.ids.seller, buyer: f.ids.buyer, variant: f.ids.variant, listing_ids: [f.ids.listing], reservation_ids: [f.ids.reservation], lot_ids: [f.ids.lot] }),
    authorize: async () => {}, validateNew: async () => {},
    mutate: async (tx: Tx, id: string) => {
      const body = { operation: "ADJUST", reservation_id: f.ids.reservation, new_quantity: newQuantity, stock_version: stockVersion, reservation_version: reservationVersion };
      const [row] = await tx.$queryRawUnsafe<{ plan: AdjustPlan }[]>('SELECT plan_adjust_v1($1::jsonb) plan', JSON.stringify(body));
      const p = row!.plan;
      await tx.$executeRawUnsafe('INSERT INTO "ReservationRevision"(id,reservation_id,revision_no,quantity,agreed_unit_price_cents,effective_cost_total_cents,recorded_quantity,defaulted_quantity,actor_id,cause,prior_revision_id) VALUES ($1::uuid,$2::uuid,$3,$4,$5::bigint,$6::bigint,$7,$8,$9::uuid,\'ADJUST\',$10::uuid)', p.new_revision, f.ids.reservation, p.prior_revision_no + 1, p.new_quantity, p.price, p.effective_cost_total_cents, p.recorded_quantity, p.defaulted_quantity, f.ids.seller, f.ids.revision);
      for (const a of p.allocations) {
        await tx.$executeRawUnsafe('INSERT INTO "ReservationAllocation"(id,reservation_id,revision_id,lot_id,seller_id,variant_id,condition,ordinal,quantity,source_unit_cost_cents,cost_provenance,effective_unit_cost_cents,defaulted,lot_cost_version,lot_version_at_accept) VALUES ($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6::uuid,$7::"Condition",$8,$9,$10::bigint,$11::"CostProvenance",$12::bigint,$13,$14,$15)', a.allocation_id, f.ids.reservation, p.new_revision, a.lot_id, f.ids.seller, f.ids.variant, p.condition, a.ordinal, a.quantity, a.source_unit_cost_cents, a.cost_provenance, a.effective_unit_cost_cents, a.defaulted, a.lot_cost_version, a.lot_version_at_accept);
      }
      await tx.$executeRawUnsafe('UPDATE "Reservation" SET quantity=$1::int,current_revision_id=$2::uuid,version=version+1 WHERE id=$3::uuid', p.new_quantity, p.new_revision, f.ids.reservation);
      await tx.$executeRawUnsafe('UPDATE "StockVersion" SET version=version+1 WHERE user_id=$1::uuid AND variant_id=$2::uuid', f.ids.seller, f.ids.variant);
      await tx.$executeRawUnsafe('INSERT INTO "Outbox"(id,event_type,payload,effect_type,effect_id,event_ordinal,status,attempts) VALUES ($1::uuid,\'Adjusted\',\'{}\',\'Reservation\',$2::uuid,$3::int,\'PENDING\',0)', id, f.ids.reservation, reservationVersion + 1);
      return { resource_kind: "Reservation", resource_id: f.ids.reservation, result_version: reservationVersion + 1, outcome: "ACCEPTED" };
    },
    project: async (tx: Tx) => { const r = await tx.$queryRawUnsafe<{ quantity: number; current_revision_id: string }[]>('SELECT quantity,current_revision_id FROM "Reservation" WHERE id=$1::uuid', f.ids.reservation); return r[0]!; },
  };
}

function cancelDefinition(f: Awaited<ReturnType<typeof fixture>>) {
  return {
    command: "CancelFixture.v1", schema, identity: { kind: "USER" as const, user_id: f.ids.seller, session_id: f.session },
    discover: async () => ({ kind: "CANCEL" as const, seller: f.ids.seller, buyer: f.ids.buyer, variant: f.ids.variant, listing_ids: [f.ids.listing], reservation_ids: [f.ids.reservation], lot_ids: [] }),
    authorize: async () => {}, validateNew: async () => {},
    mutate: async (tx: Tx, id: string) => {
      await tx.$executeRawUnsafe('UPDATE "Reservation" SET status=\'CANCELLED\',cancellation_reason=\'CANCELLED_BY_PARTY\',version=version+1 WHERE id=$1::uuid', f.ids.reservation);
      await tx.$executeRawUnsafe('UPDATE "StockVersion" SET version=version+1 WHERE user_id=$1::uuid AND variant_id=$2::uuid', f.ids.seller, f.ids.variant);
      await tx.$executeRawUnsafe('INSERT INTO "Outbox"(id,event_type,payload,effect_type,effect_id,event_ordinal,status,attempts) VALUES ($1::uuid,\'Cancelled\',\'{}\',\'Reservation\',$2::uuid,0,\'PENDING\',0)', id, f.ids.reservation);
      return { resource_kind: "Reservation", resource_id: f.ids.reservation, result_version: 1, outcome: "CANCELLED" };
    },
    project: async (tx: Tx) => { const r = await tx.$queryRawUnsafe<{ status: string }[]>('SELECT status FROM "Reservation" WHERE id=$1::uuid', f.ids.reservation); return r[0]!; },
  };
}

function financialDefinition(f: Awaited<ReturnType<typeof fixture>>) {
  return {
    command: "FinancialFixture.v1", schema, identity: { kind: "USER" as const, user_id: f.ids.seller, session_id: f.session },
    discover: async () => ({ kind: "FINANCIAL_CORRECTION" as const, seller: f.ids.seller, variant: f.ids.variant, ledger_entry_id: f.ledger, listing_ids: [], reservation_ids: [], lot_ids: [] }),
    authorize: async () => {}, validateNew: async () => {},
    mutate: async (tx: Tx, id: string) => {
      await tx.$executeRawUnsafe('INSERT INTO "FinancialCorrection"(id,ledger_entry_id,before,after,reason,actor_id,created_receipt_id) VALUES ($1::uuid,$2::uuid,$3::jsonb,$4::jsonb,\'manual audit correction\',$5::uuid,$1::uuid)', id, f.ledger, JSON.stringify({ proceeds_cents: "300", cost_cents: "200" }), JSON.stringify({ proceeds_cents: "320", cost_cents: "200" }), f.ids.seller);
      await tx.$executeRawUnsafe('INSERT INTO "Outbox"(id,event_type,payload,effect_type,effect_id,event_ordinal,status,attempts) VALUES ($1::uuid,\'FinancialCorrected\',\'{}\',\'FinancialCorrection\',$1::uuid,0,\'PENDING\',0)', id);
      return { resource_kind: "FinancialCorrection", resource_id: id, result_version: 1, outcome: "ACCEPTED" };
    },
    project: async (tx: Tx) => { const r = await tx.$queryRawUnsafe<{ ledger_entry_id: string }[]>('SELECT ledger_entry_id FROM "FinancialCorrection" WHERE id=$1::uuid', (await tx.$queryRawUnsafe<{ id: string }[]>('SELECT id FROM "FinancialCorrection" ORDER BY created_at DESC LIMIT 1'))[0]!.id); return r[0]!; },
  };
}

test("CANCEL either-party cancels pending reservation, bumps seller stock only, no transfer", async () => {
  const f = await fixture();
  try {
    const accepted = await executeGuarded(f.runtime, cancelDefinition(f), "cancel-1", input);
    expect(accepted.accepted.outcome).toBe("CANCELLED");
    expect((await f.a.query('SELECT status,cancellation_reason,version FROM "Reservation" WHERE id=$1',[f.ids.reservation])).rows[0]).toEqual({ status: "CANCELLED", cancellation_reason: "CANCELLED_BY_PARTY", version: 1 });
    expect((await f.a.query('SELECT version FROM "StockVersion" WHERE user_id=$1 AND variant_id=$2',[f.ids.seller,f.ids.variant])).rows[0]).toEqual({ version: 1 });
    expect((await f.a.query('SELECT version FROM "StockVersion" WHERE user_id=$1 AND variant_id=$2',[f.ids.buyer,f.ids.variant])).rows[0]).toEqual({ version: 0 });
    expect((await f.a.query('SELECT count(*)::int n FROM "Transfer"')).rows[0].n).toBe(0);
  } finally { await f.close(); }
});

test("ADJUST increase extends free compatible FIFO stock with a new accepted revision", async () => {
  const f = await fixture();
  try {
    const accepted = await executeGuarded(f.runtime, adjustDefinition(f, 3, 0, 0), "adjust-up", input);
    expect(accepted.accepted.outcome).toBe("ACCEPTED");
    expect(accepted.accepted.result_version).toBe(1);
    const res = (await f.a.query('SELECT quantity,version,current_revision_id FROM "Reservation" WHERE id=$1',[f.ids.reservation])).rows[0];
    expect(res.quantity).toBe(3); expect(res.version).toBe(1);
    const rev = (await f.a.query('SELECT revision_no,quantity,effective_cost_total_cents,recorded_quantity,defaulted_quantity,cause FROM "ReservationRevision" WHERE id=$1',[res.current_revision_id])).rows[0];
    expect(rev).toEqual({ revision_no: 2, quantity: 3, effective_cost_total_cents: "300", recorded_quantity: 3, defaulted_quantity: 0, cause: "ADJUST" });
    const allocs = (await f.a.query('SELECT ordinal,quantity,effective_unit_cost_cents::text e FROM "ReservationAllocation" WHERE revision_id=$1 ORDER BY ordinal',[res.current_revision_id])).rows;
    expect(allocs).toEqual([{ ordinal: 1, quantity: 3, e: "100" }]);
  } finally { await f.close(); }
});

test("ADJUST authoritative planner rejects extension beyond capacity including retained pins", async () => {
  const f = await fixture();
  try {
    // Five owned copies, two retained pins. Asking for six must fail in the
    // authoritative planner, not return a plan that the later guard rejects.
    const definition = adjustDefinition(f, 6, 0, 0);
    const probe = {
      ...definition,
      mutate: async (tx: Tx) => {
        const [row] = await tx.$queryRawUnsafe<{ plan: AdjustPlan }[]>(
          'SELECT plan_adjust_v1($1::jsonb) plan',
          JSON.stringify({ operation: "ADJUST", reservation_id: f.ids.reservation, new_quantity: 6, stock_version: 0, reservation_version: 0 }),
        );
        // Roll back even if the planner incorrectly accepts an infeasible plan.
        throw new Error(`UNSAFE_PLAN:${JSON.stringify(row!.plan.allocations)}`);
      },
    };
    await expect(executeGuarded(f.runtime, probe, "adjust-overpin-boundary", input)).rejects.toThrow("STOCK_PROTECTED");
    expect((await f.a.query('SELECT quantity,version FROM "Reservation" WHERE id=$1', [f.ids.reservation])).rows).toEqual([{ quantity: 2, version: 0 }]);
  } finally { await f.close(); }
});

test("ADJUST decrease retains the allocation prefix and releases the tail", async () => {
  const f = await fixture();
  try {
    const accepted = await executeGuarded(f.runtime, adjustDefinition(f, 1, 0, 0), "adjust-down", input);
    expect(accepted.accepted.outcome).toBe("ACCEPTED");
    const res = (await f.a.query('SELECT quantity,current_revision_id FROM "Reservation" WHERE id=$1',[f.ids.reservation])).rows[0];
    expect(res.quantity).toBe(1);
    const rev = (await f.a.query('SELECT revision_no,quantity,effective_cost_total_cents,recorded_quantity FROM "ReservationRevision" WHERE id=$1',[res.current_revision_id])).rows[0];
    expect(rev).toEqual({ revision_no: 2, quantity: 1, effective_cost_total_cents: "100", recorded_quantity: 1 });
    const allocs = (await f.a.query('SELECT ordinal,quantity FROM "ReservationAllocation" WHERE revision_id=$1 ORDER BY ordinal',[res.current_revision_id])).rows;
    expect(allocs).toEqual([{ ordinal: 1, quantity: 1 }]);
  } finally { await f.close(); }
});

test("FINANCIAL_CORRECTION records audited before/after with no stock replay", async () => {
  const f = await fixture();
  try {
    const before = (await f.a.query('SELECT version FROM "StockVersion" WHERE user_id=$1 AND variant_id=$2',[f.ids.seller,f.ids.variant])).rows[0];
    const accepted = await executeGuarded(f.runtime, financialDefinition(f), "financial-1", input);
    expect(accepted.accepted.outcome).toBe("ACCEPTED");
    const corr = (await f.a.query('SELECT ledger_entry_id,actor_id,created_receipt_id FROM "FinancialCorrection" WHERE id=$1',[accepted.receipt_id])).rows[0];
    expect(corr).toEqual({ ledger_entry_id: f.ledger, actor_id: f.ids.seller, created_receipt_id: accepted.receipt_id });
    // No stock replay: ledger evidence and StockVersion are untouched by a correction.
    const ledger = (await f.a.query('SELECT proceeds_cents::text,cost_cents::text,gross_cents::text FROM "LedgerEntry" WHERE id=$1',[f.ledger])).rows[0];
    expect(ledger).toEqual({ proceeds_cents: "300", cost_cents: "200", gross_cents: "100" });
    expect((await f.a.query('SELECT version FROM "StockVersion" WHERE user_id=$1 AND variant_id=$2',[f.ids.seller,f.ids.variant])).rows[0]).toEqual(before);
  } finally { await f.close(); }
});

test("ADJUST stale reservation_version rejects as PREVIEW_STALE without writing", async () => {
  const f = await fixture();
  try {
    await expect(executeGuarded(f.runtime, adjustDefinition(f, 3, 0, 99), "adjust-stale", input)).rejects.toThrow(/PREVIEW_STALE|preview stale|40001/i);
    expect((await f.a.query('SELECT quantity,version FROM "Reservation" WHERE id=$1',[f.ids.reservation])).rows[0]).toEqual({ quantity: 2, version: 0 });
  } finally { await f.close(); }
});
