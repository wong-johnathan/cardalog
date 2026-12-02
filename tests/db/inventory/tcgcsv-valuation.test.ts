import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { inventoryFixture } from "./fixture";
import { InventoryValuationReader, handleValuationRequest } from "../../../src/server/inventory/valuation";

vi.mock("server-only", () => ({}));

it("requires same-game approval and an exact persisted TCGCSV variant before valuing an owner lot", async () => {
  const variants: Record<string, string> = {};
  // These are authored, isolated fixtures, not a provider download. Runtime
  // never receives seed/approval DML privileges.
  const f = await inventoryFixture({ seed: async (c, ids) => {
    for (const [game, age] of [["MTG", "-1 hour"], ["RIFTBOUND", "-1 hour"], ["LORCANA", "1 hour"]] as const) {
      await c.query(`INSERT INTO "ProviderApproval"(game_code,source,approval_ref,approved_at,enabled)
        VALUES($1,'TCGCSV','test-only approval evidence',now()+$2::interval,true)`, [game, age]);
    }
    let product = 1000;
    for (const sample of [
      { key: "current", game: "MTG", finish: "NORMAL", price: 125, age: "-1 hour" },
      { key: "zero", game: "MTG", finish: "FOIL", price: 0, age: "-2 hours" },
      { key: "missing", game: "MTG", finish: "ETCHED_FOIL", price: null, age: "-1 hour" },
      { key: "wrong_finish", game: "MTG", finish: "NORMAL", price: 900, age: "-1 hour" },
      { key: "no_mapping", game: "MTG", finish: "NORMAL", price: 900, age: "-1 hour" },
      { key: "unapproved", game: "POKEMON", finish: "REVERSE_HOLOFOIL", price: 900, age: "-1 hour" },
      { key: "future_approval", game: "LORCANA", finish: "COLD_FOIL", price: 900, age: "-1 hour" },
      { key: "stale", game: "RIFTBOUND", finish: "FOIL", price: 50, age: "-25 hours" },
      { key: "future_quote", game: "MTG", finish: "NORMAL", price: 900, age: "1 hour" },
    ]) {
      const card = randomUUID(), printing = randomUUID(), variant = randomUUID(), lot = randomUUID();
      variants[sample.key] = variant;
      await c.query('INSERT INTO "Card"(id,game_code,name) VALUES($1,$2,$3)', [card, sample.game, sample.key]);
      await c.query('INSERT INTO "Printing"(id,card_id,set_code,collector_number,language) VALUES($1,$2,\'TEST\',$3,\'en\')', [printing, card, String(product)]);
      await c.query('INSERT INTO "Variant" VALUES($1,$2,$3,\'en\')', [variant, printing, sample.finish]);
      await c.query('INSERT INTO "Lot"(id,user_id,variant_id,condition,quantity,unit_cost_cents,cost_provenance,acquired_at,fifo_tie_id) VALUES($1,$2,$3,\'NM\',1,100,\'RECORDED\',now(),$1)', [lot, ids.seller, variant]);
      if (sample.key !== "no_mapping") await c.query('INSERT INTO "SourceIdentity"(game_code,source,source_id,target_kind,target_id) VALUES($1,\'TCGCSV\',$2,\'VARIANT\',$3)', [sample.game, `${product}:${sample.key === "wrong_finish" ? "FOIL" : sample.finish}`, variant]);
      product++;
      for (const quote of [
        { source: "TCGCSV", currency: "USD", type: "MARKET", scope: "FINISH", value: 200, age: "-26 hours" },
        { source: "TCGCSV", currency: "USD", type: "MARKET", scope: "FINISH", value: sample.price, age: sample.age },
        { source: "SCRYFALL", currency: "USD", type: "USD", scope: "FINISH", value: 99999, age: "-10 minutes" },
        { source: "TCGCSV", currency: "EUR", type: "MARKET", scope: "FINISH", value: 99999, age: "-10 minutes" },
        { source: "TCGCSV", currency: "USD", type: "OTHER", scope: "FINISH", value: 99999, age: "-10 minutes" },
      ]) await c.query('INSERT INTO "PricePoint"(id,variant_id,source,currency,quote_type,source_scope,value_cents,as_of) VALUES($1,$2,$3,$4,$5,$6,$7,now()+$8::interval)', [randomUUID(), variant, quote.source, quote.currency, quote.type, quote.scope, quote.value, quote.age]);
    }
  } });
  try {
    await f.db.c.query(`GRANT SELECT ON "PricePoint" TO "${f.role}"`);
    const reader = new InventoryValuationReader(f.runtime, { user_id: f.ids.seller, session_id: f.session });
    const result = await reader.read();
    expect(result).toMatchObject({ status: "PARTIAL", total_quantity: 9, priced_quantity: 2, stale_quantity: 1, unvalued_quantity: 6,
      current_value: { amount_cents: "125", currency: "USD" }, stale_value: { amount_cents: "50", currency: "USD" } });
    const refs = Object.fromEntries(result.references.map(row => [row.variant_id, row.reference]));
    expect(refs[variants.current!]).toMatchObject({ source: "TCGCSV", source_scope: "FINISH", quote_type: "MARKET", freshness: "CURRENT", value_cents: "125" });
    expect(refs[variants.zero!]).toMatchObject({ value_cents: "0" });
    expect(refs[variants.missing!]).toMatchObject({ value_cents: null });
    expect(refs[variants.stale!]).toMatchObject({ value_cents: "50", freshness: "STALE" });
    for (const key of ["wrong_finish", "no_mapping", "unapproved", "future_approval", "future_quote"]) expect(refs[variants[key]!]).toBeNull();
    expect(await reader.read("POKEMON")).toMatchObject({ total_quantity: 1, status: "UNAVAILABLE", current_value: null });
    const response = await handleValuationRequest(new Request("http://localhost/api/collection/valuation"), async () => reader);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.text()).not.toMatch(/approval_ref|test-only approval evidence|unit_cost|lot_id/);
    await expect(f.runtime.$queryRawUnsafe('SELECT approval_ref FROM "ProviderApproval"')).rejects.toThrow();
    await expect(f.runtime.$executeRawUnsafe('UPDATE "ProviderApproval" SET enabled=false')).rejects.toThrow();
    await f.db.c.query('UPDATE "ProviderApproval" SET enabled=false WHERE game_code=\'MTG\' AND source=\'TCGCSV\'');
    // Revocation changes only the reference policy, never inventory records.
    const revoked = await reader.read();
    expect(revoked).toMatchObject({ total_quantity: 9, priced_quantity: 0, stale_quantity: 1, unvalued_quantity: 8, current_value: null });
    expect(await reader.read("MTG")).toMatchObject({ total_quantity: 6, status: "UNAVAILABLE" });
    expect((await f.db.c.query('SELECT count(*)::int n FROM "Lot" WHERE user_id=$1',[f.ids.seller])).rows[0].n).toBe(9);
  } finally { await f.close(); }
});
