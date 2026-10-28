import { randomUUID } from "node:crypto";
import { expect, test, vi } from "vitest";
vi.mock("server-only", () => ({}));
import type { AddLotRequest } from "../../../src/contracts/inventory";
import { inventoryFixture } from "./fixture";

const cents = (value: string) => ({ unit_cost: { amount_cents: value, currency: "USD" as const }, cost_provenance: value === "0" ? "RECORDED_ZERO" as const : "RECORDED" as const });

test("invalid quantity, condition, cost and scope boundaries cause zero persisted writes; inclusive maxima persist exactly", async () => {
  const f = await inventoryFixture();
  try {
    const base = { variant_id: f.ids.variant, condition: "NM" as const, quantity: 1, expected_stock_version: 0, idempotency_key: "invalid" };
    const invalid = [
      ...[-1, 0, 1.2, "1", null, NaN, Infinity, 1000001].map(quantity => ({ ...base, quantity })),
      ...[undefined, null, "", "MINT", "nm"].map(condition => ({ ...base, condition })),
      ...["-1", "1.01", "01", "1000000001"].map(amount => ({ ...base, cost: cents(amount) })),
      { ...base, cost: { unit_cost: { amount_cents: "5", currency: "EUR" }, cost_provenance: "RECORDED" } },
      { ...base, cost: { unit_cost: null, cost_provenance: "RECORDED_ZERO" } },
      { ...base, cost: { unit_cost: { amount_cents: "0", currency: "USD" }, cost_provenance: "UNKNOWN" } },
      { ...base, owner_id: f.ids.buyer }, { ...base, lot_ids: [randomUUID()] },
      { ...base, idempotency_key: "é".repeat(65) },
    ];
    for (const input of invalid) await expect(f.service.add(input as AddLotRequest)).rejects.toThrow();
    expect((await f.service.read(f.ids.variant)).stock_version).toBe(0);
    expect((await f.a.query('SELECT count(*)::int n FROM "MutationReceipt" WHERE command LIKE \'Inventory%\'')).rows[0].n).toBe(0);
    await f.service.add({ ...base, condition: "DAMAGED", quantity: 1000000, cost: cents("1000000000"), idempotency_key: "é".repeat(64) });
    await expect(f.service.add({ ...base, expected_stock_version: 1, idempotency_key: "overflow" })).rejects.toThrow("QUANTITY_LIMIT");
    const after = await f.service.read(f.ids.variant);
    expect(after).toMatchObject({ owned: 1000000, stock_version: 1 });
    expect(after.lots[0]).toMatchObject({ condition: "DAMAGED", quantity: 1000000, cost: cents("1000000000") });
  } finally { await f.close(); }
});

test("same timestamp and tie FIFO is stable by id, condition-filtered, offered floor and pinned middle survive trim", async () => {
  const early = "00000000-0000-4000-8000-000000000001", late = "ffffffff-ffff-4fff-bfff-ffffffffffff";
  const f = await inventoryFixture({ fresh: false, seed: async (c, ids) => {
    // Existing acquisition identity is immutable even during migrator seeding;
    // give the two new lots the original exact PostgreSQL timestamp/tie instead.
    const original = (await c.query('SELECT acquired_at::text stamp,fifo_tie_id FROM "Lot" WHERE id=$1', [ids.lot])).rows[0];
    await c.query('UPDATE "Lot" SET quantity=2 WHERE id=$1', [ids.lot]);
    for (const [id, condition] of [[early, "NM"], [late, "LP"]]) await c.query('INSERT INTO "Lot"(id,user_id,variant_id,condition,quantity,unit_cost_cents,cost_provenance,acquired_at,fifo_tie_id) VALUES ($1,$2,$3,$4,2,NULL,\'UNKNOWN\',$5,$6)', [id, ids.seller, ids.variant, condition, original.stamp, original.fifo_tie_id]);
    await c.query('UPDATE "Listing" SET quantity=1 WHERE id=$1', [ids.listing]);
  } });
  try {
    await f.service.keep({ variant_id: f.ids.variant, keep: 0, expected_stock_version: 0, idempotency_key: "keep" });
    const p = await f.service.preview({ variant_id: f.ids.variant, expected_stock_version: 1, operation: "REMOVE", condition: "NM", quantity: 1 });
    expect(p).toMatchObject({ owned: 6, offered: 1, reserved: 2 });
    expect(p.allocations.map(a => [a.lot_id, a.quantity])).toEqual([[early, 1]]);
    await f.service.commit({ preview_token: p.preview_token, idempotency_key: "remove" });
    await expect(f.service.preview({ variant_id: f.ids.variant, expected_stock_version: 2, operation: "REMOVE", condition: "NM", quantity: 1 })).rejects.toThrow("STOCK_PROTECTED");
    const trim = await f.service.preview({ variant_id: f.ids.variant, expected_stock_version: 2, operation: "TRIM" });
    expect(trim.allocations.map(a => [a.lot_id, a.quantity])).toEqual([[late, 2]]);
    await f.service.commit({ preview_token: trim.preview_token, idempotency_key: "trim" });
    expect((await f.service.read(f.ids.variant)).lots.map(l => [l.id, l.quantity])).toEqual([[early, 1], [f.ids.lot, 2], [late, 0]]);
    expect((await f.a.query('SELECT lot_id,quantity FROM "ReservationAllocation" WHERE reservation_id=$1', [f.ids.reservation])).rows).toEqual([{ lot_id: f.ids.lot, quantity: 2 }]);
    expect((await f.a.query('SELECT count(*)::int n FROM "Transfer"')).rows[0].n).toBe(0);
  } finally { await f.close(); }
});

test("matching receipt recovers before token expiry; new expired, tampered and changed-payload keys write nothing", async () => {
  const f = await inventoryFixture();
  try {
    await f.service.add({ variant_id: f.ids.variant, condition: "HP", quantity: 7, expected_stock_version: 0, idempotency_key: "add" });
    const p = await f.service.preview({ variant_id: f.ids.variant, expected_stock_version: 1, operation: "TRIM" });
    const commit = { preview_token: p.preview_token, idempotency_key: "lost-ack" };
    const first = await f.service.commit(commit); // deliberately discard response for retry
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 16 * 60000);
    try {
      expect((await f.service.commit(commit)).receipt_id).toBe(first.receipt_id);
      await expect(f.service.commit({ ...commit, idempotency_key: "new-expired" })).rejects.toThrow("PREVIEW_EXPIRED");
    } finally { clock.mockRestore(); }
    const [payload, mac] = p.preview_token.split(".");
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(payload!, "base64url").toString()), variant_id: randomUUID() })).toString("base64url");
    await expect(f.service.commit({ preview_token: `${forged}.${mac}`, idempotency_key: "forged" })).rejects.toThrow("FORBIDDEN");
    const next = await f.service.preview({ variant_id: f.ids.variant, expected_stock_version: 2, operation: "TRIM" });
    await expect(f.service.commit({ ...commit, preview_token: next.preview_token })).rejects.toThrow("IDEMPOTENCY_CONFLICT");
    expect((await f.service.read(f.ids.variant)).stock_version).toBe(2);
  } finally { await f.close(); }
});

test("parallel keep/trim edit has one winner, no silent reallocation or lost owner update", async () => {
  const f = await inventoryFixture();
  try {
    await f.service.add({ variant_id: f.ids.variant, condition: "LP", quantity: 7, expected_stock_version: 0, idempotency_key: "add" });
    const p = await f.service.preview({ variant_id: f.ids.variant, expected_stock_version: 1, operation: "TRIM" });
    const results = await Promise.allSettled([
      f.service.keep({ variant_id: f.ids.variant, keep: 2, expected_stock_version: 1, idempotency_key: "keep-race" }),
      f.service.commit({ preview_token: p.preview_token, idempotency_key: "trim-race" }),
    ]);
    expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter(r => r.status === "rejected")).toHaveLength(1);
    const state = await f.service.read(f.ids.variant);
    expect(state.stock_version).toBe(2);
    expect([state.owned, state.keep]).toEqual(results[0].status === "fulfilled" ? [7, 2] : [4, 4]);
    expect((await f.a.query('SELECT count(*)::int n FROM "MutationReceipt" WHERE command LIKE \'Inventory%\'')).rows[0].n).toBe(2);
  } finally { await f.close(); }
});

test("normal/special keep defaults, explicit zero, inherit and keep above owned are persisted distinctly", async () => {
  const special = randomUUID();
  const f = await inventoryFixture({ seed: async (c, ids) => {
    await c.query('INSERT INTO "Variant" VALUES ($1,$2,\'FOIL\',\'en\')', [special, ids.printing]);
  } });
  try {
    expect((await f.service.read(f.ids.variant)).keep).toBe(4);
    expect((await f.service.read(special)).keep).toBe(1);
    await f.service.add({ variant_id: special, condition: "NM", quantity: 2, expected_stock_version: 0, idempotency_key: "special" });
    await f.service.keep({ variant_id: special, keep: 1000000, expected_stock_version: 1, idempotency_key: "above-owned" });
    expect((await f.service.preview({ variant_id: special, expected_stock_version: 2, operation: "TRIM" })).removable).toBe(0);
    await f.service.keep({ variant_id: special, keep: 0, expected_stock_version: 2, idempotency_key: "zero" });
    expect((await f.service.preview({ variant_id: special, expected_stock_version: 3, operation: "TRIM" })).removable).toBe(2);
    await f.service.keep({ variant_id: special, keep: null, expected_stock_version: 3, idempotency_key: "inherit" });
    expect((await f.service.preview({ variant_id: special, expected_stock_version: 4, operation: "TRIM" })).removable).toBe(1);
    expect((await f.a.query('SELECT keep FROM "KeepOverride" WHERE user_id=$1 AND variant_id=$2', [f.ids.seller, special])).rows).toEqual([{ keep: null }]);
  } finally { await f.close(); }
});
