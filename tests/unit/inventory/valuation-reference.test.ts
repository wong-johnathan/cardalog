import { expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { selectReference, productionReferencePolicy, persistedReferencePolicy, handleValuationRequest, type ReferencePolicy, type QuoteRow } from "../../../src/server/inventory/valuation";
import { GET } from "../../../app/api/collection/valuation/route";
const policy: ReferencePolicy = { MTG: { SCRYFALL: { enabled: true, rights: "VERIFIED" } } };
const now = Date.parse("2026-10-27T12:00:00Z");
const quote = (overrides: Partial<QuoteRow> = {}): QuoteRow => ({ source: "SCRYFALL", currency: "USD", quote_type: "USD", source_scope: "FINISH", value_cents: "1500", as_of: "2026-10-27T11:00:00.000000Z", ...overrides });
const select = (rows: QuoteRow[], p = policy, finish = "NORMAL") => selectReference("MTG", finish, rows, now, p);
it("ships every production game/source disabled and unverified", () => {
  expect(Object.keys(productionReferencePolicy).sort()).toEqual(["GA", "LORCANA", "MTG", "POKEMON", "RIFTBOUND"]);
  for (const sources of Object.values(productionReferencePolicy)) for (const rule of Object.values(sources ?? {})) expect(rule).toEqual({ enabled: false, rights: "UNVERIFIED" });
  expect(select([quote()], productionReferencePolicy)).toMatchObject({ reference: null, reasons: ["NO_ENABLED_SOURCE", "RIGHTS_UNVERIFIED"] });
});
it("selects latest exact native USD finish quote, never a fallback", () => {
  const result = select([quote({ value_cents: "999", as_of: "2026-10-27T10:00:00.000000Z" }), quote()]);
  expect(result.reference).toMatchObject({ value_cents: "1500", source_scope: "FINISH", freshness: "CURRENT", mapping: "EXACT" });
  for (const bad of [{ source: "TCGCSV" }, { currency: "EUR" }, { quote_type: "USD_FOIL" }, { source_scope: "CONDITION" }, { source: "TCGDEX" }]) expect(select([quote(bad)]).reasons).toEqual(["NO_QUOTE_FOR_FINISH"]);
  expect(select([quote()], policy, "FOIL").reference).toBeNull();
  expect(select([quote({ quote_type: "USD_FOIL" })], policy, "FOIL").reference).not.toBeNull();
  expect(select([quote()], policy, "ETCHED").reference).toBeNull();
});
it("never falls back from latest missing quote and rejects contradictory ties", () => {
  expect(select([quote({ as_of: "2026-10-27T10:00:00.000000Z" }), quote({ value_cents: null })])).toMatchObject({ reference: { value_cents: null }, reasons: ["NO_QUOTE_FOR_FINISH"] });
  expect(select([quote(), quote({ value_cents: "1501" })])).toEqual({ reference: null, reasons: ["AMBIGUOUS_QUOTE"] });
  expect(select([quote(), quote()]).reference?.value_cents).toBe("1500");
});
it("reports stale separately, exact24h current, future unavailable, zero valid", () => {
  expect(select([quote({ as_of: "2026-10-26T12:00:00.000000Z" })]).reference?.freshness).toBe("CURRENT");
  expect(select([quote({ as_of: "2026-10-26T11:59:59.999999Z" })])).toMatchObject({ reference: { freshness: "STALE" }, reasons: ["STALE_ONLY"] });
  expect(select([quote({ as_of: "2026-10-27T12:00:00.000001Z" })]).reference).toBeNull();
  expect(select([quote({ value_cents: "0" })]).reference?.value_cents).toBe("0");
});
it("denies unverified enablement and multiple enabled sources without precedence", () => {
  expect(select([quote()], { MTG: { SCRYFALL: { enabled: true, rights: "UNVERIFIED" } } }).reference).toBeNull();
  expect(select([quote()], { MTG: { SCRYFALL: { enabled: true, rights: "VERIFIED" }, TCGCSV: { enabled: true, rights: "VERIFIED" } } }).reasons).toEqual(["AMBIGUOUS_QUOTE"]);
});

it("persisted TCGCSV approval enables a native market quote for only active games", () => {
  const market = quote({ source: "TCGCSV", quote_type: "MARKET", value_cents: "99" });
  expect(select([market], persistedReferencePolicy(false))).toMatchObject({ reference: null, reasons: ["NO_ENABLED_SOURCE", "RIGHTS_UNVERIFIED"] });
  for (const [game, finish] of [["MTG", "ETCHED_FOIL"], ["POKEMON", "REVERSE_HOLOFOIL"], ["LORCANA", "COLD_FOIL"], ["RIFTBOUND", "FOIL"]]) {
    expect(selectReference(game!, finish!, [market, quote({ value_cents: "9000" })], now, persistedReferencePolicy(true))).toMatchObject({
      reference: { source: "TCGCSV", currency: "USD", quote_type: "MARKET", source_scope: "FINISH", value_cents: "99", freshness: "CURRENT" },
    });
    expect(selectReference(game!, finish!, [quote()], now, persistedReferencePolicy(true)).reference).toBeNull();
  }
  expect(selectReference("GA", "NORMAL", [market], now, persistedReferencePolicy(true)).reference).toBeNull();
});

it("real route rejects anonymous before pool construction; failures never leak financial SQL or log", async () => {
  const request = new Request("http://localhost/api/collection/valuation");
  expect((await GET(request)).status).toBe(401);
  const log = vi.spyOn(console, "error");
  try {
    const response = await handleValuationRequest(request, async () => ({ read: async () => { throw new Error('SELECT unit_cost_cents private_owner WHERE token=secret'); } }));
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ ok: false, error: { code: "UNAVAILABLE" } });
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(log).not.toHaveBeenCalled();
    expect((await handleValuationRequest(new Request(request.url, { method: "POST" }), async () => ({ read: vi.fn() }))).status).toBe(405);
  } finally { log.mockRestore(); }
});

it("valuation accepts only an optional game scope and retains aggregate and private read behavior", async () => {
  const read = vi.fn();
  const resolve = async () => ({ read });
  const route = (query = "") => handleValuationRequest(new Request(`http://localhost/api/collection/valuation${query}`), resolve);
  for (const [query, scope] of [["", undefined], ["?game=ALL", undefined], ["?game=MTG", "MTG"], ["?game=LORCANA", "LORCANA"]] as const) {
    expect((await route(query)).status).toBe(200);
    expect(read).toHaveBeenLastCalledWith(scope);
  }
  read.mockClear();
  for (const query of ["?game=&game=MTG", "?game=", "?game=UNKNOWN", "?game=MTG&game=LORCANA", "?owner=other", "?game=MTG&source=SCRYFALL"]) {
    expect((await route(query)).status).toBe(422);
  }
  expect(read).not.toHaveBeenCalled();
  expect((await handleValuationRequest(new Request("http://localhost/api/collection/valuation?game=UNKNOWN"), async () => null)).status).toBe(401);
});
