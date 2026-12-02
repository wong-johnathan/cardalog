import { expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { ingestionFixture } from "./fixture";
import { prepareFixturePage } from "../../../src/server/ingestion/adapter";
import { catalogueFixtures } from "../../../fixtures/catalogue/corpus";
import { CatalogueReader } from "../../../src/server/catalogue/service";

type Fixture = Awaited<ReturnType<typeof ingestionFixture>>;
type MarketGame = "LORCANA" | "POKEMON";
const row = (product_id: string, finish: string, market_price_cents: string | null) => ({
  product_id, group_id: "9001", name: "Café authored market fixture", set_name: "Authored market set", collector_number: "01a",
  attributes: { rarity: "Rare", type: "Character" }, finish, market_price_cents,
});
const payload = (game: MarketGame, cursor: string, previous_cursor: string | null, observed_at: string, rows: ReturnType<typeof row>[]) => ({
  source: "TCGCSV", game, cursor, previous_cursor, observed_at, snapshot_version: observed_at,
  mapping_version: "tcgcsv-v1", code_version: "TCGCSV-v1", rows,
});
async function claim(f: Fixture, game: MarketGame) {
  await f.db.c.query('INSERT INTO "ProviderApproval"(game_code,source,approval_ref,approved_at,enabled) VALUES($1,\'TCGCSV\',\'Authored test records only\',now(),true)', [game]);
  await f.db.c.query(`INSERT INTO "${f.db.schema}_jobs".capability VALUES($1,'ingestion.v1','ingestion',$2)`, [f.role, `TCGCSV:${game}`]);
  return (await f.c.query("SELECT * FROM claim_job_v1('ingestion',$1,60)", [`TCGCSV:${game}`])).rows[0] as { job_id: string; run_id: string; fence: string };
}
async function apply(f: Fixture, lease: Awaited<ReturnType<typeof claim>>, page: unknown) {
  await f.c.query("SELECT ingest_tcgcsv_page_v1($1::uuid,$2::uuid,$3::bigint,$4::jsonb)", [lease.job_id, lease.run_id, lease.fence, JSON.stringify(page)]);
}

it("reads only approved live products, exact USD market observations and UTC-day movers through a restricted role", async () => {
  const f = await ingestionFixture();
  try {
    await f.apply(prepareFixturePage(catalogueFixtures.filter(r => r.game === "MTG"), "synthetic:0", null));
    const live = new CatalogueReader(f.runtime);
    expect(await live.browse()).toMatchObject({ mode: "unavailable", total: 0 });
    const l = await claim(f, "LORCANA"), p = await claim(f, "POKEMON");
    await apply(f, l, payload("LORCANA", "one", null, "2026-01-01T19:07:31Z", [row("123", "NORMAL", "100"), row("123", "COLD_FOIL", "150")]));
    await apply(f, l, payload("LORCANA", "two", "one", "2026-01-02T19:09:42Z", [row("123", "NORMAL", "140"), row("123", "COLD_FOIL", null)]));
    await apply(f, p, payload("POKEMON", "one", null, "2026-01-01T19:07:31Z", [row("124", "HOLOFOIL", "100")]));
    await f.db.c.query('UPDATE "ProviderApproval" SET enabled=false WHERE game_code=\'POKEMON\'');
    const browse = await live.browse({ game: "ALL", q: "café" });
    expect(browse).toMatchObject({ mode: "live", total: 2 });
    expect(browse.rows.every(card => card.game === "LORCANA" && card.faces.length === 0 && card.attributes.set_name === "Authored market set")).toBe(true);
    expect(await live.browse({ game: "POKEMON" })).toMatchObject({ mode: "unavailable", total: 0 });
    expect(await live.browse({ game: "LORCANA", set: "Authored market set", page_size: 1 })).toMatchObject({ total: 2, rows: [expect.any(Object)] });
    const normal = browse.rows.find(card => card.finish === "NORMAL")!, foil = browse.rows.find(card => card.finish === "COLD_FOIL")!;
    expect(await live.detail(normal.id, Date.parse("2026-01-02T20:00:00Z"))).toMatchObject({ mode: "live", reference: { source: "TCGCSV", quote_type: "MARKET", freshness: "CURRENT", value: { amount_cents: "140" }, condition_specific: false } });
    expect(await live.detail(foil.id, Date.parse("2026-01-02T20:00:00Z"))).toMatchObject({ reference: null });
    expect((await live.history(foil.id, "2026-01-01", "2026-01-02")).days).toMatchObject([
      { points: [{ value: { amount_cents: "150" } }] }, { points: [], reason: "UNAVAILABLE" },
    ]);
    expect(await live.sets("ALL")).toMatchObject({ mode: "live", rows: [{ game: "LORCANA", set_code: "TCGCSV-9001", set_name: "Authored market set", count: 2 }] });
    expect(await live.set("LORCANA:TCGCSV-9001")).toMatchObject({ mode: "live", completion: { denominator: 1 } });
    const movers = await live.movers("2026-01-01T00:00:00Z", "2026-01-02T00:00:00Z", "ALL");
    expect(movers).toMatchObject({
      mode: "live", comparison: "UTC_DAY_LATEST_MARKET", total_ranked: 1, total_excluded: 1,
      rows: [{ id: normal.id, delta_cents: "40", percent_basis_points: "4000", baseline_as_of: "2026-01-01T19:07:31.000000Z", current_as_of: "2026-01-02T19:09:42.000000Z" }],
      excluded: [{ id: foil.id, reason: "MISSING_CURRENT" }],
    });
    expect(await live.moversWindow("ALL")).toEqual({ mode: "live", from: "2026-01-01T00:00:00Z", to: "2026-01-02T00:00:00Z" });
    expect((await new CatalogueReader(f.runtime, true).browse()).rows.every(card => card.game === "MTG")).toBe(true);
    await f.db.c.query('UPDATE "ProviderApproval" SET enabled=false');
    await expect(live.detail(normal.id)).rejects.toThrow("NOT_FOUND");
    expect(await live.browse()).toMatchObject({ mode: "unavailable", total: 0 });
  } finally { await f.close(); }
});
