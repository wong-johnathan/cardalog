import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { inventoryFixture } from "./fixture";
import { InventoryValuationReader, type ReferencePolicy } from "../../../src/server/inventory/valuation";
const fixturePolicy: ReferencePolicy = { MTG: { SCRYFALL: { enabled: true, rights: "VERIFIED" } } };

// G04: a newer null quote must replace an older eligible quote (no fallback),
// and the read must not mutate cost lots or a pre-existing completed ledger.
// The migrator-phase seed is the writer; the restricted-runtime reader is the
// read seam. True post-provisioning PricePoint writes remain B7's admitted
// ingestion writer, which has no recipe in migrations 001-016.
it("latest null replaces older eligible point; cost lots and pre-existing completed ledger stay unchanged", async () => {
  const ledger = randomUUID();
  const f = await inventoryFixture({ fresh: false, seed: async (c, ids) => {
    await c.query('INSERT INTO "PricePoint"(id,variant_id,source,currency,quote_type,source_scope,value_cents,as_of) VALUES ($1,$2,\'SCRYFALL\',\'USD\',\'USD\',\'FINISH\',1500,now()-interval \'1 hour\')', [randomUUID(), ids.variant]);
    await c.query('INSERT INTO "PricePoint"(id,variant_id,source,currency,quote_type,source_scope,value_cents,as_of) VALUES ($1,$2,\'SCRYFALL\',\'USD\',\'USD\',\'FINISH\',NULL,now()-interval \'30 minutes\')', [randomUUID(), ids.variant]);
    await c.query('INSERT INTO "LedgerEntry"(id,user_id,kind,variant_id,condition,quantity,proceeds_cents,cost_cents,gross_cents,evidence) VALUES ($1,$2,\'SALE\',$3,\'NM\',2,300,200,100,\'{}\')', [ledger, ids.seller, ids.variant]);
  } });
  try {
    await f.db.c.query(`GRANT SELECT ON "PricePoint" TO "${f.role}"`);
    const before = await f.service.read(f.ids.variant);
    expect(before.lots[0]).toMatchObject({ quantity: 5, cost: { unit_cost: { amount_cents: "100", currency: "USD" }, cost_provenance: "RECORDED" } });
    const ledgerBefore = (await f.a.query('SELECT * FROM "LedgerEntry" ORDER BY id')).rows;
    const result = await new InventoryValuationReader(f.runtime, { user_id: f.ids.seller, session_id: f.session }, fixturePolicy).read();
    // The newer null quote replaces the older 1500: 5 copies unvalued, no 7500 fallback.
    expect(result).toMatchObject({ status: "UNAVAILABLE", current_value: null, total_quantity: 5, priced_quantity: 0, unvalued_quantity: 5 });
    expect(result.references[0]?.reference?.value_cents).toBeNull();
    expect(await f.service.read(f.ids.variant)).toEqual(before);
    expect((await f.a.query('SELECT * FROM "LedgerEntry" ORDER BY id')).rows).toEqual(ledgerBefore);
  } finally { await f.close(); }
});
