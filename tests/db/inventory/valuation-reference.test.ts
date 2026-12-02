import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { inventoryFixture } from "./fixture";
import { InventoryValuationReader, handleValuationRequest, type ReferencePolicy } from "../../../src/server/inventory/valuation";
import { resolveInventoryActor } from "../../../src/server/inventory/runtime";
const fixturePolicy: ReferencePolicy = { MTG: { SCRYFALL: { enabled: true, rights: "VERIFIED" } } };
it("exact persisted E1/E2/E6 figures use quotes, not acquisition costs or proceeds", async () => {
  // Each case is a separate restricted-runtime DB fixture. E2 partial coverage
  // uses an independently mapped unpriced variant, never different lot quotes.
  const cases = [
    { batches: [[2, 1000], [3, 2000], [1, null], [1, 0]], price: 1500, value: "10500", missing: false },
    { batches: [[2, 1000], [3, 2000], [1, null], [1, 0]], price: 1800, value: "12600", missing: false },
    { batches: [[2, 2000], [1, null], [1, 0]], price: 1800, value: "7200", missing: false },
    { batches: [[2, 2000], [1, 0]], price: 1500, value: "4500", missing: true },
    { batches: [[1000, 50]], price: 80, value: "80000", missing: false },
    { batches: [[500, 50]], price: 80, value: "40000", missing: false },
  ] as const;
  for (const sample of cases) {
    const f = await inventoryFixture({ seed: async (c, ids) => {
      for (const [quantity, cost] of sample.batches) await c.query('INSERT INTO "Lot"(id,user_id,variant_id,condition,quantity,unit_cost_cents,cost_provenance,acquired_at,fifo_tie_id) VALUES ($1,$2,$3,\'NM\',$4,$5,$6,now(),$1)', [randomUUID(), ids.seller, ids.variant, quantity, cost, cost === null ? "UNKNOWN" : cost === 0 ? "RECORDED_ZERO" : "RECORDED"]);
      // Earlier quote must not win selection after the persisted refresh.
      for (const [value, age] of [[1, "2 hours"], [sample.price, "1 hour"]] as const) await c.query('INSERT INTO "PricePoint"(id,variant_id,source,currency,quote_type,source_scope,value_cents,as_of) VALUES ($1,$2,\'SCRYFALL\',\'USD\',\'USD\',\'FINISH\',$3,now()-$4::interval)', [randomUUID(), ids.variant, value, age]);
      if (sample.missing) {
        const variant = randomUUID(), lot = randomUUID();
        await c.query('INSERT INTO "Variant" VALUES ($1,$2,\'FOIL\',\'en\')', [variant, ids.printing]);
        await c.query('INSERT INTO "Lot"(id,user_id,variant_id,condition,quantity,unit_cost_cents,cost_provenance,acquired_at,fifo_tie_id) VALUES ($1,$2,$3,\'LP\',1,NULL,\'UNKNOWN\',now(),$1)', [lot, ids.seller, variant]);
      }
    } });
    try {
      await f.db.c.query(`GRANT SELECT ON "PricePoint" TO "${f.role}"`);
      const before = await f.service.read(f.ids.variant);
      const result = await new InventoryValuationReader(f.runtime, { user_id: f.ids.seller, session_id: f.session }, fixturePolicy).read();
      expect(result.current_value).toEqual({ amount_cents: sample.value, currency: "USD" });
      expect(result.status).toBe(sample.missing ? "PARTIAL" : "COMPLETE");
      expect(result.unvalued_quantity).toBe(sample.missing ? 1 : 0);
      expect(await f.service.read(f.ids.variant)).toEqual(before);
      expect((await f.a.query('SELECT count(*)::int n FROM "LedgerEntry"')).rows[0].n).toBe(0);
    } finally { await f.close(); }
  }
});

it("persisted enabled FIXTURE source values all remaining seven, labels FINISH, production disabled and owner private", async () => {
  const f = await inventoryFixture({ fresh: false, seed: async (c, ids) => {
    for (const [cost, provenance] of [[null, "UNKNOWN"], [0, "RECORDED_ZERO"]] as const) await c.query('INSERT INTO "Lot"(id,user_id,variant_id,condition,quantity,unit_cost_cents,cost_provenance,acquired_at,fifo_tie_id) VALUES ($1,$2,$3,\'LP\',1,$4,$5,now(),$1)', [randomUUID(), ids.seller, ids.variant, cost, provenance]);
    await c.query('INSERT INTO "Listing"(id,seller_id,variant_id,condition,quantity,unit_price_cents,status) VALUES ($1,$2,$3,\'LP\',1,99999,\'ACTIVE\')', [randomUUID(), ids.seller, ids.variant]);
    for (const [value, age] of [[1500, "1 hour"], [1200, "2 hours"]] as const) await c.query('INSERT INTO "PricePoint"(id,variant_id,source,currency,quote_type,source_scope,value_cents,as_of) VALUES ($1,$2,\'SCRYFALL\',\'USD\',\'USD\',\'FINISH\',$3,now()-$4::interval)', [randomUUID(), ids.variant, value, age]);
  } });
  try {
    // Test-only read permission, no DML or guard changes; runtime remains restricted.
    await f.db.c.query(`GRANT SELECT ON "PricePoint" TO "${f.role}"`);
    const before = await f.service.read(f.ids.variant);
    const reader = new InventoryValuationReader(f.runtime, { user_id: f.ids.seller, session_id: f.session }, fixturePolicy);
    const request = (token?: string, query = "") => new Request(`http://localhost/api/collection/valuation${query}`, { headers: token ? { cookie: `cardalog_session=${token}` } : {} });
    const resolve = async (req: Request) => { const actor = await resolveInventoryActor(f.runtime, req); return actor ? new InventoryValuationReader(f.runtime, actor, fixturePolicy) : null; };
    const result = await reader.read();
    expect(result).toMatchObject({ status: "COMPLETE", total_quantity: 7, priced_quantity: 7, current_value: { amount_cents: "10500", currency: "USD" }, unavailable_reasons: [] });
    expect(result.references[0]?.reference).toMatchObject({ source: "SCRYFALL", quote_type: "USD", currency: "USD", source_scope: "FINISH", value_cents: "1500" });
    const production = await new InventoryValuationReader(f.runtime, { user_id: f.ids.seller, session_id: f.session }).read();
    expect(production).toMatchObject({ status: "UNAVAILABLE", current_value: null, unavailable_reasons: [{ variant_id: f.ids.variant, reasons: ["NO_ENABLED_SOURCE", "RIGHTS_UNVERIFIED"] }] });
    const owner = await handleValuationRequest(request(f.token), resolve);
    expect(owner.status).toBe(200);
    expect(owner.headers.get("cache-control")).toBe("private, no-store");
    expect(owner.headers.get("vary")).toBe("Cookie");
    const body = await owner.text();
    expect(body).toContain('"amount_cents":"10500"');
    expect(body).not.toMatch(/unit_cost|cost_provenance|proceeds|gross|session_id|lot_id/);
    const buyer = await handleValuationRequest(request(f.buyerToken), resolve);
    expect(buyer.status).toBe(200);
    expect(await buyer.json()).toMatchObject({ data: { status: "EMPTY", total_quantity: 0, references: [] } });
    expect((await handleValuationRequest(request(), resolve)).status).toBe(401);
    expect((await handleValuationRequest(request("invalid"), resolve)).status).toBe(401);
    expect((await handleValuationRequest(request(f.token, `?owner=${f.ids.buyer}`), resolve)).status).toBe(422);
    await expect(new InventoryValuationReader(f.runtime, { user_id: f.ids.buyer, session_id: f.session }, fixturePolicy).read()).rejects.toThrow("FORBIDDEN");
    expect(await f.service.read(f.ids.variant)).toEqual(before);
    expect((await f.a.query('SELECT count(*)::int n FROM "LedgerEntry"')).rows[0].n).toBe(0);
    expect((await f.a.query('SELECT count(*)::int n FROM "Transfer"')).rows[0].n).toBe(0);
  } finally { await f.close(); }
});

it("persisted source/currency/type/scope/time boundaries and all five games reconcile without substitution", async () => {
  const variants: Record<string, string> = {};
  const games = ["MTG", "POKEMON", "GA", "RIFTBOUND", "LORCANA"];
  const f = await inventoryFixture({ seed: async (c, ids) => {
    const cases = ["current", "stale", "null", "eur", "scope", "type", "source", "future", "zero", ...games];
    for (const name of cases) {
      const game = games.includes(name) ? name : "MTG";
      const card = randomUUID(), printing = randomUUID(), variant = randomUUID(); variants[name] = variant;
      await c.query('INSERT INTO "Card"(id,game_code,name) VALUES ($1,$2,$3)', [card, game, name]);
      await c.query('INSERT INTO "Printing"(id,card_id,set_code,collector_number,language) VALUES ($1,$2,\'TEST\',$3,\'en\')', [printing, card, name]);
      await c.query('INSERT INTO "Variant" VALUES ($1,$2,\'NORMAL\',\'en\')', [variant, printing]);
      const lot = randomUUID();
      await c.query('INSERT INTO "Lot"(id,user_id,variant_id,condition,quantity,unit_cost_cents,cost_provenance,acquired_at,fifo_tie_id) VALUES ($1,$2,$3,\'NM\',1,NULL,\'UNKNOWN\',now(),$1)', [lot, ids.seller, variant]);
      const source = game !== "MTG" || name === "source" ? "TCGCSV" : "SCRYFALL";
      await c.query('INSERT INTO "PricePoint"(id,variant_id,source,currency,quote_type,source_scope,value_cents,as_of) VALUES ($1,$2,$3,$4,$5,$6,$7,now()+$8::interval)', [randomUUID(), variant, source, name === "eur" ? "EUR" : "USD", name === "type" ? "USD_FOIL" : source === "TCGCSV" ? "MARKET" : "USD", name === "scope" ? "CONDITION" : "FINISH", name === "null" ? null : name === "zero" ? 0 : 80, name === "stale" ? "-25 hours" : name === "future" ? "1 hour" : "-1 hour"]);
    }
  } });
  try {
    await f.db.c.query(`GRANT SELECT ON "PricePoint" TO "${f.role}"`);
    const policy: ReferencePolicy = Object.fromEntries(games.map(game => [game, { [game === "MTG" ? "SCRYFALL" : "TCGCSV"]: { enabled: true, rights: "VERIFIED" } }]));
    const reader = new InventoryValuationReader(f.runtime, { user_id: f.ids.seller, session_id: f.session }, policy);
    const result = await reader.read();
    expect(result).toMatchObject({ status: "PARTIAL", total_quantity: 14, priced_quantity: 7, stale_quantity: 1, unvalued_quantity: 6, current_value: { amount_cents: "480", currency: "USD" }, stale_value: { amount_cents: "80", currency: "USD" } });
    for (const name of ["eur", "scope", "type", "source", "future"]) expect(result.references.find(r => r.variant_id === variants[name])?.reference).toBeNull();
    expect(result.unavailable_reasons.find(r => r.variant_id === variants.stale)?.reasons).toEqual(["STALE_ONLY"]);
    for (const game of games) expect(result.references.find(r => r.variant_id === variants[game])?.reference).toMatchObject({ source_scope: "FINISH", value_cents: "80", mapping: "EXACT" });
    // Scope applies to holdings and quote/reference computation, not just
    // displayed rows. No separate owner parameter enters the query.
    for (const game of ["POKEMON", "GA", "RIFTBOUND", "LORCANA"] as const) {
      const scoped = await reader.read(game);
      expect(scoped).toMatchObject({ status: "COMPLETE", total_quantity: 1, priced_quantity: 1, current_value: { amount_cents: "80", currency: "USD" }, unavailable_reasons: [] });
      expect(scoped.references.map(row => row.variant_id)).toEqual([variants[game]]);
      expect((await f.service.read(variants[game]!, game)).owned).toBe(1);
      await expect(f.service.read(variants[game]!, "MTG")).rejects.toThrow("NOT_FOUND");
    }
    const mtg = await reader.read("MTG");
    expect(mtg.total_quantity).toBe(10);
    for (const game of ["POKEMON", "GA", "RIFTBOUND", "LORCANA"]) expect(mtg.references.some(r => r.variant_id === variants[game])).toBe(false);
    expect((await reader.read()).references).toEqual(result.references);
    const resolve = async (req: Request) => { const actor = await resolveInventoryActor(f.runtime, req); return actor ? new InventoryValuationReader(f.runtime, actor, policy) : null; };
    const request = new Request("http://localhost/api/collection/valuation?game=LORCANA", { headers: { cookie: `cardalog_session=${f.buyerToken}` } });
    const response = await handleValuationRequest(request, resolve);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ data: { status: "EMPTY", total_quantity: 0, references: [] } });
  } finally { await f.close(); }
});
