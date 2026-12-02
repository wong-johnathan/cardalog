import { expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { ingestionFixture } from "./fixture";
import { prepareFixturePage } from "../../../src/server/ingestion/adapter";
import { CatalogueReader } from "../../../src/server/catalogue/service";
import { catalogueFixtures } from "../../../fixtures/catalogue/corpus";

it("separates the four game catalogues, identically named sets and mover windows using real restricted reads", async () => {
  const f = await ingestionFixture();
  try {
    const games = ["MTG", "POKEMON", "RIFTBOUND", "LORCANA"] as const;
    const source = "SHARED:DEMO";
    for (const [index, game] of games.entries()) {
      const lease = game === "MTG" ? f.lease : (await f.c.query("SELECT * FROM claim_job_v1('ingestion',$1,60)", [`SYNTHETIC:v1:${game}`])).rows[0]!;
      const page = prepareFixturePage(catalogueFixtures.filter(row => row.game === game).map(row => ({ ...row, set_code: source })), "scope:0", null);
      await f.apply(page, f.c, lease);
      await f.apply({ ...page, cursor: "scope:1", previous_cursor: page.cursor, observed_at: "2026-01-03T00:00:00Z",
        rows: page.rows.map(row => ({ ...row, price_cents: String((index + 2) * 100) })) }, f.c, lease);
    }
    const reader = new CatalogueReader(f.runtime, true);
    const start = "2026-01-01T00:00:00Z", end = "2026-01-03T00:00:00Z";
    const all = await reader.sets();
    expect(all.rows).toHaveLength(games.length);
    let total = 0;
    for (const [index, game] of games.entries()) {
      const cards = await reader.browse({ game });
      expect(cards.total).toBeGreaterThan(0);
      total += cards.total;
      const ids = cards.rows.map(card => card.id).sort();
      expect(await reader.sets(game)).toMatchObject({ rows: [{ game, set_code: source, count: cards.total }] });
      const set = await reader.set(`${game}:${source}`);
      expect(set.targets.map(card => card.id).sort()).toEqual(ids);
      const movers = await reader.movers(start, end, game);
      expect(movers.game).toBe(game);
      expect(movers.rows.map(card => card.id).sort()).toEqual(ids);
      expect(Object.keys(movers.byId).sort()).toEqual(ids);
      expect(movers.excluded).toEqual([]);
      for (const row of movers.rows) expect(row.delta_cents).toBe(String((index + 1) * 100));
      for (const card of Object.values(movers.byId)) expect(card.game).toBe(game);
    }
    expect((await reader.movers(start, end)).rows).toHaveLength(total);
    expect(await reader.sets("GA")).toMatchObject({ rows: [] });
    expect(await reader.movers(start, end, "GA")).toMatchObject({ rows: [], excluded: [], byId: {} });
  } finally { await f.close(); }
});
