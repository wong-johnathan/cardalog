import { expect, test, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { handleInventoryRequest } from "../../../src/server/inventory/http";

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
