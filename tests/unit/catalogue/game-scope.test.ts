import { expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { catalogueScopeSql } from "../../../src/server/catalogue/query";
import { CatalogueReader } from "../../../src/server/catalogue/service";
import { handleCatalogueRequest } from "../../../src/server/catalogue/http";

const from = "2026-01-01T00:00:00Z";
const to = "2026-01-03T00:00:00Z";
const range = new URLSearchParams({ from, to });

it("binds scopes without interpolating arbitrary game or set identity values", () => {
  expect(catalogueScopeSql()).toEqual({ game: "ALL", where: "s.source='SYNTHETIC:v1'", values: [] });
  expect(catalogueScopeSql("RIFTBOUND", "SET:01")).toEqual({
    game: "RIFTBOUND",
    where: 's.source=\'SYNTHETIC:v1\' AND c.game_code=$1::"GameCode" AND p.set_code=$2::text',
    values: ["RIFTBOUND", "SET:01"],
  });
});

it("validates the movers and set scopes before resolving the catalogue reader", async () => {
  const resolve = vi.fn(() => { throw new Error("DB_MUST_NOT_OPEN"); });
  for (const query of ["game=UNKNOWN", "game=MTG&game=POKEMON", "owner_id=private"]) {
    const movers = await handleCatalogueRequest(new Request(`http://localhost/api/catalogue/movers?${range}&${query}`), "MOVERS", resolve);
    const sets = await handleCatalogueRequest(new Request(`http://localhost/api/catalogue/sets?${query}`), "SETS", resolve);
    expect(movers.status).toBe(422);
    expect(sets.status).toBe(422);
  }
  const wrongRange = await handleCatalogueRequest(new Request(`http://localhost/api/catalogue/movers?from=${to}&to=${from}`), "MOVERS", resolve);
  expect(wrongRange.status).toBe(422);
  expect(resolve).not.toHaveBeenCalled();
  const movers = vi.fn().mockResolvedValue({}), sets = vi.fn().mockResolvedValue({});
  const reader = { movers, sets } as unknown as CatalogueReader;
  expect((await handleCatalogueRequest(new Request(`http://localhost/api/catalogue/movers?${range}&game=POKEMON`), "MOVERS", () => reader)).status).toBe(200);
  expect((await handleCatalogueRequest(new Request(`http://localhost/api/catalogue/movers?${range}`), "MOVERS", () => reader)).status).toBe(200);
  expect((await handleCatalogueRequest(new Request("http://localhost/api/catalogue/sets?game=LORCANA"), "SETS", () => reader)).status).toBe(200);
  expect(movers.mock.calls).toEqual([[from, to, "POKEMON"], [from, to, "ALL"]]);
  expect(sets).toHaveBeenCalledWith("LORCANA");
});

it("scopes the variant and point queries before ranking and returns matching card names in two queries", async () => {
  const id = "00000000-0000-4000-8000-000000000001";
  const excluded = "00000000-0000-4000-8000-000000000002";
  const query = vi.fn().mockResolvedValueOnce([
    { id, name: "Fixture A", game: "MTG" },
    { id: excluded, name: "Fixture B", game: "MTG" },
  ]).mockResolvedValueOnce([
    { variant_id: id, source: "SYNTHETIC:v1", currency: "USD", quote_type: "SNAPSHOT", source_scope: "FINISH", value_cents: "100", as_of: "2026-01-01T00:00:00.000500Z" },
    { variant_id: id, source: "SYNTHETIC:v1", currency: "USD", quote_type: "SNAPSHOT", source_scope: "FINISH", value_cents: "150", as_of: "2026-01-03T00:00:00.000500Z" },
  ]);
  const reader = new CatalogueReader({ $queryRawUnsafe: query } as unknown as ConstructorParameters<typeof CatalogueReader>[0], true);
  expect(await reader.movers(from, to, "MTG")).toMatchObject({
    game: "MTG",
    byId: { [id]: { name: "Fixture A", game: "MTG" }, [excluded]: { name: "Fixture B", game: "MTG" } },
    rows: [{ id, delta_cents: "50", percent_basis_points: "5000" }],
    excluded: [{ id: excluded, reason: "MISSING_BASELINE" }],
  });
  expect(query).toHaveBeenCalledTimes(2);
  for (const call of query.mock.calls) {
    expect(call[0]).toContain('c.game_code=$1::"GameCode"');
    expect(call[0]).toContain("s.source='SYNTHETIC:v1'");
    expect(call[1]).toBe("MTG");
  }
  expect(query.mock.calls[1]![0]).toContain("pp.source='SYNTHETIC:v1'");
  expect(query.mock.calls[1]!.slice(1)).toEqual(["MTG", "2026-01-01T00:00:00.000Z", "2026-01-03T00:00:00.000Z"]);
});

it("returns set summaries in one scoped aggregate and checks only DB approval with the source gate closed", async () => {
  const rows = [{ game: "POKEMON", set_code: "DEMO-POKEMON", count: 4 }];
  const query = vi.fn().mockResolvedValue(rows);
  const db = { $queryRawUnsafe: query } as unknown as ConstructorParameters<typeof CatalogueReader>[0];
  expect(await new CatalogueReader(db, true).sets("POKEMON")).toMatchObject({ game: "POKEMON", rows, mode: "fixture" });
  expect(query).toHaveBeenCalledOnce();
  expect(query.mock.calls[0]?.[0]).toContain("GROUP BY c.game_code,p.set_code");
  expect(query.mock.calls[0]?.[0]).toContain('c.game_code=$1::"GameCode"');
  expect(query.mock.calls[0]?.[1]).toBe("POKEMON");
  query.mockClear();
  query.mockResolvedValue([{ approved: false }]);
  const closed = new CatalogueReader(db, false);
  expect(await closed.sets("POKEMON")).toMatchObject({ game: "POKEMON", rows: [], mode: "unavailable" });
  expect(await closed.movers(from, to, "POKEMON")).toMatchObject({ game: "POKEMON", rows: [], byId: {}, excluded: [], mode: "unavailable" });
  expect(query).toHaveBeenCalledTimes(2);
  for (const call of query.mock.calls) expect(call[0]).toContain('FROM "ProviderApproval"');
});


it("keeps real source scope game-bound and never uses the fixture Unicode fallback", async () => {
  const query = vi.fn().mockResolvedValueOnce([{ approved: true }])
    .mockResolvedValueOnce([{ total: 0, unicode_fallback: true }]).mockResolvedValueOnce([]);
  const reader = new CatalogueReader({ $queryRawUnsafe: query } as unknown as ConstructorParameters<typeof CatalogueReader>[0]);
  expect(await reader.browse({ game: "LORCANA", set: "Market Set", q: "abc" })).toMatchObject({ mode: "live", total: 0 });
  expect(query).toHaveBeenCalledTimes(3);
  expect(query.mock.calls[0]![1]).toBe("LORCANA");
  for (const call of query.mock.calls.slice(1)) {
    expect(call[0]).toContain("s.source='TCGCSV'");
    expect(call[0]).toContain('pa.game_code=c.game_code');
    expect(call[0]).toContain('pa.enabled IS TRUE');
    expect(call[0]).toContain("c.gameplay_fields->>'set_name'");
    expect(call[0]).not.toContain("SYNTHETIC:v1");
  }
  expect(query.mock.calls[2]![0]).toContain("LIMIT 24 OFFSET 0");
});
