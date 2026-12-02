import { afterEach, beforeEach, expect, test, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { handleInventoryRequest, type InventoryAction } from "../../../src/server/inventory/http";
import { InventoryService } from "../../../src/server/inventory/service";

beforeEach(() => vi.stubEnv("CARDALOG_TRUSTED_ORIGIN", "https://cardalog.test"));
afterEach(() => vi.unstubAllEnvs());

const request = (origin?: string) => new Request("https://cardalog.test/api/collection/lots", { method: "POST", headers: { ...(origin ? { origin } : {}), "content-type": "application/json" }, body: "{}" });
test("collection write rejects absent or foreign Origin before accessing credentials or persistence", async () => {
  const resolve = vi.fn();
  for (const origin of [undefined, "https://attacker.test", "null"]) {
    const response = await handleInventoryRequest(request(origin), "ADD", { resolve });
    expect(response.status).toBe(403);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.json()).toEqual({ ok: false, error: { code: "FORBIDDEN" } });
  }
  expect(resolve).not.toHaveBeenCalled();
});
test("anonymous collection never returns validation details or inventory", async () => {
  const resolve = vi.fn().mockResolvedValue(null);
  const response = await handleInventoryRequest(request("https://cardalog.test"), "ADD", { resolve });
  expect(response.status).toBe(401);
  expect(await response.json()).toEqual({ ok: false, error: { code: "UNAUTHENTICATED" } });
});
test("internal and SQL failures never serialize private payloads or log them", async () => {
  const logs = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const response = await handleInventoryRequest(request("https://cardalog.test"), "ADD", { resolve: async () => { throw new Error("SQL Lot unit_cost_cents=987654 secret"); } });
    expect(response.status).toBe(503);
    expect(await response.text()).toBe('{"ok":false,"error":{"code":"UNAVAILABLE"}}');
    expect(logs).not.toHaveBeenCalled();
  } finally { logs.mockRestore(); }
});

const actions: InventoryAction[] = ["ADD", "KEEP", "PREVIEW", "REMOVE", "TRIM", "RECLASSIFY", "COST_PREVIEW", "COST"];
function internalRequest(headers: Record<string, string> = {}, url = "http://inventory-internal.test:3000/api/collection/lots") {
  return new Request(url, {
    method: "POST", headers: { host: "cardalog.test", origin: "https://cardalog.test", "content-type": "application/json", ...headers }, body: "{}",
  });
}
test.each(actions)("%s accepts configured browser origin and received Host despite internal Next URL, retaining authentication", async action => {
  const resolve = vi.fn().mockResolvedValue(null);
  const result = await handleInventoryRequest(internalRequest(), action, { resolve });
  expect(result.status).toBe(401);
  expect(resolve).toHaveBeenCalledOnce();
  expect(await result.json()).toEqual({ ok: false, error: { code: "UNAUTHENTICATED" } });
});

test.each(actions)("%s rejects untrusted authority/configuration before resolver or writes", async action => {
  const resolve = vi.fn();
  const cases: { headers?: Record<string, string>; config?: string; missingOrigin?: boolean; missingConfig?: boolean }[] = [
    { headers: { host: "attacker.test" } }, { headers: { host: "cardalog.test@attacker.test" } },
    { headers: { host: "cardalog.test,attacker.test" } }, { headers: { host: "cardalog.test/path" } },
    { headers: { origin: "https://attacker.test" } }, { headers: { origin: "null" } },
    { missingOrigin: true }, { headers: { "sec-fetch-site": "cross-site" } },
    { headers: { host: "attacker.test", "x-forwarded-host": "cardalog.test", "x-forwarded-proto": "https" } },
    { missingConfig: true }, { config: "https://cardalog.test/" }, { config: "https://cardalog.test/path" },
    { config: "https://cardalog.test?query" }, { config: "https://user@cardalog.test" }, { config: "invalid" },
  ];
  for (const url of ["http://inventory-internal.test:3000/api/collection/lots", "https://cardalog.test/api/collection/lots"]) for (const c of cases) {
    vi.stubEnv("CARDALOG_TRUSTED_ORIGIN", c.missingConfig ? undefined : c.config ?? "https://cardalog.test");
    const req = internalRequest(c.headers, url);
    if (c.missingOrigin) req.headers.delete("origin");
    const result = await handleInventoryRequest(req, action, { resolve });
    expect(result.status, JSON.stringify(c)).toBe(403);
    expect(await result.json()).toEqual({ ok: false, error: { code: "FORBIDDEN" } });
  }
  expect(resolve).not.toHaveBeenCalled();
});

test.each(["ADD", "KEEP"] as const)("%s dispatches validated payload under internal URL without trusting forwarded authority", async action => {
  const method = action === "ADD" ? "add" : "keep";
  const call = vi.spyOn(InventoryService.prototype, method).mockResolvedValue({
    receipt_id: "00000000-0000-4000-8000-000000000002",
    accepted: { resource_kind: "Inventory", resource_id: "00000000-0000-4000-8000-000000000002", result_version: 1, outcome: "ACCEPTED" },
    current: { stock_version: 1, keep: 0, lots: [], owned: 2, offered: 0, reserved: 0, removable: 2, retained: 0 },
  });
  try {
    const service = Object.create(InventoryService.prototype) as InventoryService;
    const body = { variant_id: "00000000-0000-4000-8000-000000000001", expected_stock_version: 0, idempotency_key: "origin-test", ...(action === "ADD" ? { condition: "NM", quantity: 2 } : { keep: 0 }) };
    const req = internalRequest({ "x-forwarded-host": "attacker.test", "x-forwarded-proto": "http" });
    const result = await handleInventoryRequest(new Request(req, { body: JSON.stringify(body) }), action, { resolve: async () => service });
    expect(result.status).toBe(200);
    expect(call).toHaveBeenCalledWith(body);
  } finally { call.mockRestore(); }
});

test("GET private read remains independent of mutation origin configuration and requires authentication", async () => {
  vi.stubEnv("CARDALOG_TRUSTED_ORIGIN", undefined);
  const resolve = vi.fn().mockResolvedValue(null);
  const result = await handleInventoryRequest(new Request("http://inventory-internal.test/api/collection/lots"), "READ", { resolve });
  expect(result.status).toBe(401);
  expect(resolve).toHaveBeenCalledOnce();
});

test("GET lot reads dispatch a validated optional game and reject unknown, duplicate or foreign query fields", async () => {
  const variantId = "00000000-0000-4000-8000-000000000001";
  const read = vi.spyOn(InventoryService.prototype, "read").mockResolvedValue({
    stock_version: 1, keep: 4, lots: [], owned: 0, offered: 0, reserved: 0, retained: 0, removable: 0,
  });
  try {
    const resolve = async () => Object.create(InventoryService.prototype) as InventoryService;
    const route = (query = "") => handleInventoryRequest(new Request(`https://cardalog.test/api/collection/lots?variant_id=${variantId}${query}`), "READ", { resolve });
    for (const [query, scope] of [["", undefined], ["&game=ALL", undefined], ["&game=POKEMON", "POKEMON"], ["&game=RIFTBOUND", "RIFTBOUND"]] as const) {
      expect((await route(query)).status).toBe(200);
      expect(read).toHaveBeenLastCalledWith(variantId, scope);
    }
    read.mockClear();
    for (const query of ["&game=", "&game=UNKNOWN", "&game=MTG&game=POKEMON", "&owner=other", `&variant_id=${variantId}`]) {
      expect((await route(query)).status).toBe(422);
    }
    expect(read).not.toHaveBeenCalled();
    read.mockRejectedValue(new Error("NOT_FOUND"));
    const mismatch = await route("&game=LORCANA");
    expect(mismatch.status).toBe(404);
    expect(await mismatch.json()).toEqual({ ok: false, error: { code: "NOT_FOUND" } });
  } finally { read.mockRestore(); }
});

test("mutation game selectors cannot override the immutable variant or preview scope", async () => {
  const add = vi.spyOn(InventoryService.prototype, "add");
  try {
    const requestWithScope = internalRequest({}, "https://cardalog.test/api/collection/lots?game=MTG");
    const body = { variant_id: "00000000-0000-4000-8000-000000000001", expected_stock_version: 0, idempotency_key: "game-scope", condition: "NM", quantity: 2 };
    const result = await handleInventoryRequest(new Request(requestWithScope, { body: JSON.stringify(body) }), "ADD", { resolve: async () => Object.create(InventoryService.prototype) as InventoryService });
    expect(result.status).toBe(422);
    expect(add).not.toHaveBeenCalled();
  } finally { add.mockRestore(); }
});
