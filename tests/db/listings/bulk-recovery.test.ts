import { randomUUID } from "node:crypto";
import { PrismaPg } from "@prisma/adapter-pg";
import { expect, test, vi } from "vitest";
import { PrismaClient } from "../../../src/server/generated/prisma/client";
import { ListingsService } from "../../../src/server/listings/service";
import { markDefiniteRollback } from "../../../src/server/transactions/kernel";
import { listingsFixture } from "./fixture";
import { commitAckProxy } from "../transactions/commit-proxy";

vi.mock("server-only", () => ({}));

async function bulkFixture() {
  return listingsFixture({ seed: async (c, ids) => {
    for (const condition of ["LP", "MP", "HP"]) {
      const id = randomUUID();
      await c.query(`INSERT INTO "Lot"(id,user_id,variant_id,condition,quantity,unit_cost_cents,cost_provenance,acquired_at,fifo_tie_id)
        VALUES($1,$2,$3,$4,1,100,'RECORDED',now(),$1)`, [id, ids.seller, ids.variant, condition]);
    }
  } });
}

async function expireSession(f: Awaited<ReturnType<typeof listingsFixture>>) {
  await f.db.c.query('ALTER TABLE "Session" DISABLE TRIGGER guard_admit');
  await f.db.c.query("UPDATE \"Session\" SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [f.session]);
  await f.db.c.query('ALTER TABLE "Session" ENABLE TRIGGER guard_admit');
}

async function renewSession(f: Awaited<ReturnType<typeof listingsFixture>>) {
  await f.db.c.query('ALTER TABLE "Session" DISABLE TRIGGER guard_admit');
  await f.db.c.query("UPDATE \"Session\" SET expires_at=clock_timestamp()+interval '1 hour' WHERE id=$1", [f.session]);
  await f.db.c.query('ALTER TABLE "Session" ENABLE TRIGGER guard_admit');
}

test("mixed bulk outcomes reconcile and same-key retry never duplicates a committed row", async () => {
  const f = await bulkFixture();
  try {
    const preview = await f.service.bulkPreview({ rows: [
      { pricing_mode: "FLAT", variant_id: f.ids.variant, condition: "NM", quantity: 1, unit_price_cents: "100" },
      { pricing_mode: "FLAT", variant_id: f.ids.variant, condition: "LP", quantity: 1, unit_price_cents: "100" },
      { pricing_mode: "FLAT", variant_id: f.ids.variant, condition: "MP", quantity: 1, unit_price_cents: "100" },
      { pricing_mode: "REFERENCE", variant_id: f.ids.variant, condition: "HP", quantity: 1, adjustment_bps: 0, floor_cents: "0" },
    ], expected_stock_versions: { [f.ids.variant]: 0 } });
    const target = f.service as unknown as { createGuarded: (...args: unknown[]) => Promise<unknown> };
    const original = target.createGuarded.bind(f.service);
    let inject = true;
    target.createGuarded = async (...args) => {
      if (args[3] === "LP") throw markDefiniteRollback(new Error("STOCK_PROTECTED"));
      if (inject && args[3] === "MP") throw new Error("INJECTED_BEFORE_COMMIT");
      return original(...args);
    };
    const input = { preview_token: preview.preview_token, idempotency_key: "tracked-mixed" };
    const first = await f.service.bulkCommit(input);
    expect(first.rows.map((row) => row.outcome)).toEqual(["CREATED", "FAILED", "UNKNOWN", "SKIPPED"]);
    expect((await f.service.bulkStatus(input)).rows[2]!.outcome).toBe("UNKNOWN");
    inject = false;
    const retry = await f.service.bulkCommit(input);
    expect(retry.rows.map((row) => row.outcome)).toEqual(["CREATED", "FAILED", "CREATED", "SKIPPED"]);
    expect(retry.rows[0]!.receipt_id).toBe(first.rows[0]!.receipt_id);
    expect((await f.db.c.query('SELECT count(*)::int n FROM "Listing" WHERE quantity=1')).rows[0].n).toBe(2);
  } finally { await f.close(); }
});

test("a real lost COMMIT acknowledgement reconciles the durable receipt without duplicate writes", async () => {
  const f = await bulkFixture();
  const proxy = await commitAckProxy(f.runtimeUrl);
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: proxy.url, options: `-c search_path=${f.db.schema}` }, { schema: f.db.schema }) });
  const service = new ListingsService(db, { user_id: f.ids.seller, session_id: f.session }, f.key);
  try {
    const preview = await service.bulkPreview({ rows: [
      { pricing_mode: "FLAT", variant_id: f.ids.variant, condition: "NM", quantity: 1, unit_price_cents: "100" },
    ], expected_stock_versions: { [f.ids.variant]: 0 } });
    const input = { preview_token: preview.preview_token, idempotency_key: "tracked-lost-ack" };
    proxy.arm(true);
    const initial = await service.bulkCommit(input);
    expect(proxy.dropped()).toBe(1);
    expect(initial.rows[0]!.outcome).toBe("UNKNOWN");
    proxy.restore();
    const reconciled = await f.service.bulkStatus(input);
    expect(reconciled.rows[0]).toMatchObject({ outcome: "CREATED", receipt_id: expect.any(String) });
    expect((await f.service.bulkCommit(input)).rows[0]!.receipt_id).toBe(reconciled.rows[0]!.receipt_id);
    expect((await f.db.c.query('SELECT count(*)::int n FROM "Listing" WHERE quantity=1')).rows[0].n).toBe(1);
  } finally {
    await db.$disconnect();
    await proxy.close();
    await f.close();
  }
}, 60_000);

test("lost COMMIT acknowledgement followed by expired recovery stays unknown until authorized same-key reconciliation", async () => {
  const f = await bulkFixture();
  const proxy = await commitAckProxy(f.runtimeUrl, () => expireSession(f));
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: proxy.url, options: `-c search_path=${f.db.schema}` }, { schema: f.db.schema }) });
  const service = new ListingsService(db, { user_id: f.ids.seller, session_id: f.session }, f.key);
  try {
    const preview = await service.bulkPreview({ rows: [
      { pricing_mode: "FLAT", variant_id: f.ids.variant, condition: "NM", quantity: 1, unit_price_cents: "100" },
    ], expected_stock_versions: { [f.ids.variant]: 0 } });
    const input = { preview_token: preview.preview_token, idempotency_key: "tracked-lost-ack-expired" };
    const lotsBefore = (await f.db.c.query('SELECT * FROM "Lot" ORDER BY id')).rows;
    proxy.arm();
    const initial = await service.bulkCommit(input);
    expect(proxy.dropped()).toBe(1);
    expect(initial.rows[0]).toMatchObject({ outcome: "UNKNOWN", listing_id: null, receipt_id: null });

    const receipts = (await f.db.c.query('SELECT id,resource_id FROM "MutationReceipt" WHERE command=\'ListingCreate.v1\'')).rows;
    const listings = (await f.db.c.query('SELECT id,quantity FROM "Listing" WHERE quantity=1')).rows;
    expect(receipts).toHaveLength(1);
    expect(listings).toEqual([{ id: receipts[0].resource_id, quantity: 1 }]);
    expect((await f.db.c.query('SELECT version FROM "StockVersion" WHERE user_id=$1 AND variant_id=$2', [f.ids.seller, f.ids.variant])).rows).toEqual([{ version: 1 }]);
    expect((await f.db.c.query('SELECT * FROM "Lot" ORDER BY id')).rows).toEqual(lotsBefore);

    await renewSession(f);
    const status = await f.service.bulkStatus(input);
    expect(status.rows[0]).toMatchObject({ outcome: "CREATED", listing_id: receipts[0].resource_id, receipt_id: receipts[0].id });
    expect((await f.service.bulkCommit(input)).rows[0]).toMatchObject({ outcome: "CREATED", listing_id: receipts[0].resource_id, receipt_id: receipts[0].id });
    expect((await f.db.c.query('SELECT count(*)::int n FROM "Listing" WHERE quantity=1')).rows[0].n).toBe(1);
    expect((await f.db.c.query('SELECT count(*)::int n FROM "MutationReceipt" WHERE command=\'ListingCreate.v1\'')).rows[0].n).toBe(1);
  } finally {
    await db.$disconnect();
    await proxy.close();
    await f.close();
  }
}, 60_000);

test("an ambiguous error message containing FORBIDDEN is not treated as a proven rollback", async () => {
  const f = await bulkFixture();
  try {
    const preview = await f.service.bulkPreview({ rows: [
      { pricing_mode: "FLAT", variant_id: f.ids.variant, condition: "NM", quantity: 1, unit_price_cents: "100" },
    ], expected_stock_versions: { [f.ids.variant]: 0 } });
    const target = f.service as unknown as { createGuarded: (...args: unknown[]) => Promise<unknown> };
    target.createGuarded = async () => { throw new Error("UPSTREAM_FORBIDDEN_GATEWAY_ACK_UNKNOWN"); };
    const result = await f.service.bulkCommit({ preview_token: preview.preview_token, idempotency_key: "tracked-ambiguous-forbidden" });
    expect(result.rows[0]).toMatchObject({ outcome: "UNKNOWN", listing_id: null, receipt_id: null, error_code: "NOT_COMMITTED_YET" });
    expect((await f.db.c.query('SELECT count(*)::int n FROM "Listing" WHERE quantity=1')).rows[0].n).toBe(0);
    expect((await f.db.c.query('SELECT count(*)::int n FROM "MutationReceipt" WHERE command=\'ListingCreate.v1\'')).rows[0].n).toBe(0);
  } finally { await f.close(); }
});

test("bulk READY rows deny an expired session before and between guarded writes", async () => {
  const before = await bulkFixture();
  try {
    const preview = await before.service.bulkPreview({ rows: [
      { pricing_mode: "FLAT", variant_id: before.ids.variant, condition: "NM", quantity: 1, unit_price_cents: "100" },
    ], expected_stock_versions: { [before.ids.variant]: 0 } });
    expect(preview.rows[0]!.status).toBe("READY");
    await expireSession(before);
    const denied = await before.service.bulkCommit({ preview_token: preview.preview_token, idempotency_key: "expired-before" });
    expect(denied.rows[0]).toMatchObject({ outcome: "FAILED", error_code: "FORBIDDEN" });
    expect((await before.db.c.query('SELECT count(*)::int n FROM "Listing" WHERE quantity=1')).rows[0].n).toBe(0);
    expect((await before.db.c.query('SELECT count(*)::int n FROM "MutationReceipt" WHERE command=\'ListingCreate.v1\'')).rows[0].n).toBe(0);
  } finally { await before.close(); }

  const between = await bulkFixture();
  try {
    const preview = await between.service.bulkPreview({ rows: [
      { pricing_mode: "FLAT", variant_id: between.ids.variant, condition: "NM", quantity: 1, unit_price_cents: "100" },
      { pricing_mode: "FLAT", variant_id: between.ids.variant, condition: "LP", quantity: 1, unit_price_cents: "100" },
    ], expected_stock_versions: { [between.ids.variant]: 0 } });
    expect(preview.rows.map((row) => row.status)).toEqual(["READY", "READY"]);
    const target = between.service as unknown as { createGuarded: (...args: unknown[]) => Promise<unknown> };
    const original = target.createGuarded.bind(between.service);
    let calls = 0;
    target.createGuarded = async (...args) => {
      const result = await original(...args);
      if (++calls === 1) await expireSession(between);
      return result;
    };
    const result = await between.service.bulkCommit({ preview_token: preview.preview_token, idempotency_key: "expired-between" });
    expect(result.rows.map((row) => [row.outcome, row.error_code])).toEqual([["CREATED", null], ["FAILED", "FORBIDDEN"]]);
    expect((await between.db.c.query('SELECT condition,quantity FROM "Listing" WHERE quantity=1 ORDER BY condition')).rows).toEqual([{ condition: "NM", quantity: 1 }]);
    expect((await between.db.c.query('SELECT count(*)::int n FROM "MutationReceipt" WHERE command=\'ListingCreate.v1\'')).rows[0].n).toBe(1);
  } finally { await between.close(); }
});
