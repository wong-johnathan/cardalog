import { randomUUID } from "node:crypto";
import { expect, test, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { InventoryService } from "../../../src/server/inventory/service";
import { inventoryFixture } from "./fixture";

// AC-009 / G05: keep_default resolution is COALESCE(KeepOverride, VariantPolicy,
// finish default). Prove the override/inherit chain never bleeds across owners,
// games or finishes. Existing default tests have no VariantPolicy rows.
test("owner/game/finish VariantPolicy scoping and KeepOverride precedence do not bleed", async () => {
  const f = await inventoryFixture({ fresh: false, seed: async (c, ids) => {
    const insert = async (game: string, finish: string, name: string) => {
      const card = randomUUID(), printing = randomUUID(), variant = randomUUID();
      await c.query('INSERT INTO "Card"(id,game_code,name) VALUES ($1,$2,$3)', [card, game, name]);
      await c.query('INSERT INTO "Printing"(id,card_id,set_code,collector_number,language) VALUES ($1,$2,\'SET\',\'01\',\'en\')', [printing, card]);
      await c.query('INSERT INTO "Variant" VALUES ($1,$2,$3,\'en\')', [variant, printing, finish]);
    };
    await insert("MTG", "FOIL", "mtg-foil");
    await insert("POKEMON", "NORMAL", "pkmn-normal");
    await insert("POKEMON", "FOIL", "pkmn-foil");
    await c.query('INSERT INTO "VariantPolicy"(user_id,game_code,keep_default) VALUES ($1,\'MTG\',9)', [ids.seller]);
    await c.query('INSERT INTO "KeepOverride"(user_id,variant_id,keep) VALUES ($1,$2,3)', [ids.seller, ids.variant]);
  } });
  const variantBy = async (name: string) => (await f.db.c.query('SELECT v.id FROM "Variant" v JOIN "Printing" p ON p.id=v.printing_id JOIN "Card" c ON c.id=p.card_id WHERE c.name=$1', [name])).rows[0].id as string;
  try {
    const foil = await variantBy("mtg-foil");
    const pkmnN = await variantBy("pkmn-normal");
    const pkmnF = await variantBy("pkmn-foil");
    const seller = f.service;
    const buyer = new InventoryService(f.runtime, { user_id: f.ids.buyer, session_id: f.buyerSession }, f.key);
    // Seller: KeepOverride wins over policy; policy wins over finish default.
    expect((await seller.read(f.ids.variant)).keep).toBe(3);
    expect((await seller.read(foil)).keep).toBe(9);
    expect((await seller.read(pkmnN)).keep).toBe(4);
    expect((await seller.read(pkmnF)).keep).toBe(1);
    // Buyer: no rows -> finish defaults only, no bleed from seller policy/override.
    expect((await buyer.read(f.ids.variant)).keep).toBe(4);
    expect((await buyer.read(foil)).keep).toBe(1);
    expect((await buyer.read(pkmnN)).keep).toBe(4);
    expect((await buyer.read(pkmnF)).keep).toBe(1);
    expect((await f.a.query('SELECT game_code,keep_default::int FROM "VariantPolicy" WHERE user_id=$1', [f.ids.seller])).rows).toEqual([{ game_code: "MTG", keep_default: 9 }]);
  } finally { await f.close(); }
});
