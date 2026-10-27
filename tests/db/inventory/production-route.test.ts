import { randomUUID } from "node:crypto";
import { expect, test, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { getRuntime, inventoryRoute, valuationRoute } from "../../../src/server/inventory/runtime";
import { inventoryFixture } from "./fixture";

// G05: exercise the actual production route seam (DATABASE_URL + preview key ->
// getRuntime -> resolveInventoryActor -> restricted-role read), not the
// dependency-injected handler cores. Matrix: positive owner read, invalid
// resource, anonymous/buyer isolation, cross-site write denial, valuation
// method/query errors and the production all-sources-disabled policy.
test("production route path authorizes owner read via restricted DATABASE_URL + preview key; invalid resource and method/error matrix", async () => {
  const f = await inventoryFixture({ fresh: false });
  const prevDb = process.env.DATABASE_URL, prevKey = process.env.INVENTORY_PREVIEW_KEY;
  try {
    process.env.DATABASE_URL = f.roleUrl;
    process.env.INVENTORY_PREVIEW_KEY = "a".repeat(64);
    await f.db.c.query(`ALTER ROLE "${f.role}" SET search_path TO "${f.db.schema}"`);
    const get = (path: string, cookie?: string, origin?: string, method = "GET") => new Request(`https://cardalog.test/api/collection/${path}`, { method, headers: { ...(cookie ? { cookie: `cardalog_session=${cookie}` } : {}), ...(origin ? { origin } : {}) } });
    const ok = await inventoryRoute(get(`lots?variant_id=${f.ids.variant}`, f.token), "READ");
    expect(ok.status).toBe(200);
    expect(ok.headers.get("cache-control")).toBe("private, no-store");
    expect(ok.headers.get("vary")).toBe("Cookie");
    const data = (await ok.json()).data;
    expect(data).toMatchObject({ owned: 5, keep: 4, reserved: 2, offered: 0 });
    expect((await inventoryRoute(get(`lots?variant_id=${randomUUID()}`, f.token), "READ")).status).toBe(404);
    expect((await inventoryRoute(get("lots?variant_id=not-a-uuid", f.token), "READ")).status).toBe(422);
    expect((await inventoryRoute(get(`lots?variant_id=${f.ids.variant}`), "READ")).status).toBe(401);
    const buyer = await inventoryRoute(get(`lots?variant_id=${f.ids.variant}`, f.buyerToken), "READ");
    expect(buyer.status).toBe(200);
    expect((await buyer.json()).data.lots).toEqual([]);
    expect((await inventoryRoute(get("lots", f.token, "https://attacker.test", "POST"), "ADD")).status).toBe(403);
    await f.db.c.query(`GRANT SELECT ON "PricePoint" TO "${f.role}"`);
    const valuation = await valuationRoute(get("valuation", f.token));
    expect(valuation.status).toBe(200);
    expect(valuation.headers.get("cache-control")).toBe("private, no-store");
    expect((await valuation.json()).data.status).toBe("UNAVAILABLE");
    expect((await valuationRoute(new Request("https://cardalog.test/api/collection/valuation", { method: "POST", headers: { cookie: `cardalog_session=${f.token}` } }))).status).toBe(405);
    expect((await valuationRoute(get(`valuation?owner=${f.ids.seller}`, f.token))).status).toBe(422);
  } finally {
    if (prevDb === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = prevDb;
    if (prevKey === undefined) delete process.env.INVENTORY_PREVIEW_KEY; else process.env.INVENTORY_PREVIEW_KEY = prevKey;
    try { getRuntime().db.$disconnect(); } catch { /* runtime may be uninitialized on fixture failure */ }
    await f.close();
  }
});
