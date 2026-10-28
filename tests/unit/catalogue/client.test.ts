import { describe, expect, it } from "vitest";
import {
  appliedFacetCount, defaultQuery, defaultSort, gameFacets, hasNarrowingFilters,
  queryFromRecord, serializeQuery, toApiParams, viewFromNormalized,
} from "../../../src/components/catalogue/query";
import { formatBasisPoints, formatCents } from "../../../src/components/catalogue/money";
import { ResponseGate } from "../../../src/components/catalogue/http";
import { serializeJsonLd } from "../../../src/components/catalogue/seo";
import { priceTicks } from "../../../src/components/insights/PriceChart";

describe("catalogue view query helpers", () => {
  it("parses and sanitizes URL records, distinguishing explicit All from absent and bad values", () => {
    expect(queryFromRecord({}).game).toBe("ALL");
    expect(queryFromRecord({ game: "MTG" }).game).toBe("MTG");
    expect(queryFromRecord({ game: "BOGUS" }).game).toBe("ALL");
    expect(queryFromRecord({ game: ["MTG", "GA"] }).game).toBe("MTG");
    expect(queryFromRecord({ q: "hello" }).q).toBe("hello");
    expect(queryFromRecord({ page: "3" }).page).toBe(3);
    expect(queryFromRecord({ page: "x" }).page).toBe(1);
    expect(queryFromRecord({ page: "0" }).page).toBe(1);
  });

  it("chooses a contextual default sort", () => {
    expect(defaultSort("")).toBe("name");
    expect(defaultSort("demonic")).toBe("relevance");
  });

  it("serializes committed state with explicit game=ALL, omitting unset fields", () => {
    const q = defaultQuery();
    expect(serializeQuery(q)).toBe("game=ALL&sort=name");
    const params = new URLSearchParams(serializeQuery({ ...q, game: "MTG", q: "demo", sort: "relevance", page: 2, facets: { rarity: "RARE", color: "BLUE" } }));
    expect(params.get("game")).toBe("MTG");
    expect(params.get("q")).toBe("demo");
    expect(params.get("sort")).toBe("relevance");
    expect(params.get("page")).toBe("2");
    expect(params.get("rarity")).toBe("RARE");
    expect(params.get("color")).toBe("BLUE");
  });

  it("sends the full API query including page_size", () => {
    const api = toApiParams(defaultQuery());
    expect(api.get("page_size")).toBe("24");
    expect(api.get("page")).toBe("1");
    expect(api.get("game")).toBe("ALL");
  });

  it("counts a selected game plus applied narrowing facets only, ignoring incompatible ones", () => {
    expect(appliedFacetCount(defaultQuery())).toBe(0);
    expect(appliedFacetCount({ ...defaultQuery(), game: "MTG" })).toBe(1);
    expect(appliedFacetCount({ ...defaultQuery(), game: "MTG", facets: { rarity: "RARE", color: "BLUE" } })).toBe(3);
    expect(appliedFacetCount({ ...defaultQuery(), game: "MTG", facets: { ink: "SAPPHIRE" } })).toBe(1);
    expect(appliedFacetCount({ ...defaultQuery(), game: "MTG", facets: { rarity: "RARE" } })).toBe(2);
  });

  it("exposes only the game-specific facets for the selected game", () => {
    expect(gameFacets("MTG")).toEqual(["color", "mana_value"]);
    expect(gameFacets("LORCANA")).toEqual(["ink", "inkable"]);
    expect(gameFacets("ALL")).toEqual([]);
  });

  it("reflects server-authoritative normalized queries back onto view state", () => {
    const v = viewFromNormalized({ game: "MTG", q: "", sort: "name", page: 1, page_size: 24 } as never);
    expect(v.facets).toEqual({});
    const v2 = viewFromNormalized({ game: "LORCANA", q: "x", sort: "relevance", page: 2, page_size: 24, ink: "SAPPHIRE" } as never);
    expect(v2.facets).toEqual({ ink: "SAPPHIRE" });
    expect(v2.sort).toBe("relevance");
  });

  it("reports whether narrowing filters are present", () => {
    expect(hasNarrowingFilters(defaultQuery())).toBe(false);
    expect(hasNarrowingFilters({ ...defaultQuery(), game: "GA" })).toBe(true);
  });
});

describe("money display helpers", () => {
  it("formats cents as USD strings, preserving the negative sign", () => {
    expect(formatCents("0")).toBe("$0.00");
    expect(formatCents("1050")).toBe("$10.50");
    expect(formatCents("-5")).toBe("-$0.05");
    expect(formatCents(null)).toBe("—");
  });

  it("formats signed basis points as percentages", () => {
    expect(formatBasisPoints("5000")).toBe("+50.00%");
    expect(formatBasisPoints("-250")).toBe("-2.50%");
    expect(formatBasisPoints(null)).toBe("—");
  });
});

describe("ResponseGate latest-response-wins", () => {
  it("distinguishes older request tokens from the current one", () => {
    const gate = new ResponseGate();
    const first = gate.next();
    const second = gate.next();
    expect(first).not.toBe(gate.current());
    expect(second).toBe(gate.current());
  });
});

describe("structured data serialization", () => {
  it("cannot terminate its script element when catalogue text is untrusted", () => {
    const serialized = serializeJsonLd({ name: "</script><script>alert(1)</script>", note: "a&b" });
    expect(serialized).not.toContain("</script");
    expect(serialized).toContain("\\u003c/script");
    expect(JSON.parse(serialized).name).toBe("</script><script>alert(1)</script>");
  });
});

describe("price chart ticks", () => {
  it("keeps every axis tick on an integer-cent boundary", () => {
    expect(priceTicks(100, 201)).toEqual([100, 151, 201]);
    expect(priceTicks(100, 101)).toEqual([100, 101]);
  });
});
