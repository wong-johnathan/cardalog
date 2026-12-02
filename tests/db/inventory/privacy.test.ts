import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { InventoryService } from "../../../src/server/inventory/service";
import { handleInventoryRequest, type InventoryAction } from "../../../src/server/inventory/http";
import { resolveInventoryActor } from "../../../src/server/inventory/runtime";
import { inventoryFixture } from "./fixture";

beforeEach(() => vi.stubEnv("CARDALOG_TRUSTED_ORIGIN", "https://cardalog.test"));
afterEach(() => vi.unstubAllEnvs());

function request(path: string, token?: string, body?: unknown) {
  return new Request(`https://cardalog.test/api/collection/${path}`, { method: body === undefined ? "GET" : "POST", headers: { origin: "https://cardalog.test", "content-type": "application/json", ...(token ? { cookie: `cardalog_session=${token}` } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}
function dependencies(f: Awaited<ReturnType<typeof inventoryFixture>>) {
  return { resolve: async (req: Request) => {
    const actor = await resolveInventoryActor(f.runtime, req);
    return actor ? new InventoryService(f.runtime, actor, f.key) : null;
  } };
}

test("real cookie sessions authorize owner positives; other owner/anonymous/error/cache/log boundaries never expose seller costs", async () => {
  const f = await inventoryFixture();
  const logs = [vi.spyOn(console, "error"), vi.spyOn(console, "warn"), vi.spyOn(console, "log")];
  try {
    const deps = dependencies(f);
    const add = { variant_id: f.ids.variant, condition: "NM", quantity: 7, expected_stock_version: 0, cost: { unit_cost: { amount_cents: "987654", currency: "USD" }, cost_provenance: "RECORDED" }, idempotency_key: "owner-add" };
    const accepted = await handleInventoryRequest(request("lots", f.token, add), "ADD", deps);
    expect(accepted.status).toBe(200);
    expect(await accepted.text()).toContain('"amount_cents":"987654"');
    const owner = await handleInventoryRequest(request(`lots?variant_id=${f.ids.variant}`, f.token), "READ", deps);
    expect(owner.status).toBe(200);
    expect(owner.headers.get("cache-control")).toBe("private, no-store");
    expect(owner.headers.get("vary")).toBe("Cookie");
    const data = (await owner.json()).data;
    expect(data.owned).toBe(7);
    const scoped = await handleInventoryRequest(request(`lots?variant_id=${f.ids.variant}&game=MTG`, f.token), "READ", deps);
    expect(scoped.status).toBe(200);
    expect((await scoped.json()).data).toEqual(data);
    const mismatch = await handleInventoryRequest(request(`lots?variant_id=${f.ids.variant}&game=POKEMON`, f.token), "READ", deps);
    expect(mismatch.status).toBe(404);
    expect(await mismatch.json()).toEqual({ ok: false, error: { code: "NOT_FOUND" } });
    const other = await handleInventoryRequest(request(`lots?variant_id=${f.ids.variant}`, f.buyerToken), "READ", deps);
    expect(other.status).toBe(200);
    expect((await other.json()).data.lots).toEqual([]);
    const stolenCost = { lot_id: data.lots[0].id, expected_stock_version: 1, expected_lot_version: 0, expected_cost_version: 0, cost: add.cost, reason: "foreign" };
    const missing = await handleInventoryRequest(request("lots/cost-preview", f.buyerToken, stolenCost), "COST_PREVIEW", deps);
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ ok: false, error: { code: "NOT_FOUND" } });
    const anonymous = await handleInventoryRequest(request(`lots?variant_id=${f.ids.variant}`), "READ", deps);
    expect(anonymous.status).toBe(401);
    const forged = await handleInventoryRequest(request("lots", f.token, { ...add, owner_id: f.ids.buyer }), "ADD", deps);
    expect(forged.status).toBe(422);
    expect(await forged.text()).not.toContain("987654");
    expect(logs.every(s => s.mock.calls.length === 0)).toBe(true);
    expect((await f.service.read(f.ids.variant)).stock_version).toBe(1);
  } finally { for (const s of logs) s.mockRestore(); await f.close(); }
});

for (const status of ["disabled", "revoked", "expired"] as const) test(`real ${status} session cannot read or mutate collection`, async () => {
  const f = await inventoryFixture({ [status]: true });
  try {
    const deps = dependencies(f);
    for (const [path, action, body] of [
      [`lots?variant_id=${f.ids.variant}`, "READ", undefined],
      ["lots", "ADD", { variant_id: f.ids.variant, condition: "NM", quantity: 1, expected_stock_version: 0, idempotency_key: "denied" }],
    ] as const) {
      const r = await handleInventoryRequest(request(path, f.token, body), action, deps);
      expect(r.status).toBe(401);
      expect(await r.json()).toEqual({ ok: false, error: { code: "UNAUTHENTICATED" } });
    }
    expect((await f.a.query('SELECT count(*)::int n FROM "MutationReceipt" WHERE command LIKE \'Inventory%\'')).rows[0].n).toBe(0);
  } finally { await f.close(); }
});

test("all mutating handler adapters exercise persisted truth; wrong-operation token is denied and previews create no receipt", async () => {
  const f = await inventoryFixture();
  try {
    const deps = dependencies(f);
    const call = (action: InventoryAction, body: unknown) => handleInventoryRequest(request("fixture", f.token, body), action, deps);
    expect((await call("ADD", { variant_id: f.ids.variant, condition: "MP", quantity: 6, expected_stock_version: 0, idempotency_key: "add" })).status).toBe(200);
    expect((await call("KEEP", { variant_id: f.ids.variant, keep: 0, expected_stock_version: 1, idempotency_key: "keep" })).status).toBe(200);
    const preview = await call("PREVIEW", { variant_id: f.ids.variant, expected_stock_version: 2, operation: "REMOVE", condition: "MP", quantity: 1 });
    const p = (await preview.json()).data;
    expect((await call("TRIM", { preview_token: p.preview_token, idempotency_key: "wrong" })).status).toBe(403);
    expect((await call("REMOVE", { preview_token: p.preview_token, idempotency_key: "remove" })).status).toBe(200);
    const lot = (await f.service.read(f.ids.variant)).lots[0]!;
    const correction = { lot_id: lot.id, expected_stock_version: 3, expected_lot_version: 1, expected_cost_version: 0, cost: { unit_cost: { amount_cents: "0", currency: "USD" }, cost_provenance: "RECORDED_ZERO" }, reason: "record remaining cost" };
    const cp = await call("COST_PREVIEW", correction);
    expect(cp.status).toBe(200);
    expect((await call("COST", { ...correction, preview_token: (await cp.json()).data.preview_token, idempotency_key: "cost" })).status).toBe(200);
    for (const operation of ["RECLASSIFY", "TRIM"] as const) {
      const state = await f.service.read(f.ids.variant);
      const p = await call("PREVIEW", { variant_id: f.ids.variant, expected_stock_version: state.stock_version, operation, ...(operation === "RECLASSIFY" ? { condition: "MP", to_condition: "HP", quantity: 1 } : {}) });
      expect(p.status).toBe(200);
      expect((await call(operation, { preview_token: (await p.json()).data.preview_token, idempotency_key: operation })).status).toBe(200);
    }
    expect((await f.service.read(f.ids.variant)).owned).toBe(0);
    expect((await f.a.query('SELECT count(*)::int n FROM "MutationReceipt" WHERE command LIKE \'Inventory%\'')).rows[0].n).toBe(6);
    expect((await f.a.query('SELECT count(*)::int n FROM "LedgerEntry"')).rows[0].n).toBe(0);
    expect((await handleInventoryRequest(request(`lots?variant_id=${randomUUID()}&owner=${f.ids.seller}`, f.token), "READ", deps)).status).toBe(422);
  } finally { await f.close(); }
});
