import { describe, expect, it } from "vitest";
import { matchScryfall, artworkKey, artworkConfig, ArtworkCache } from "../../../src/server/artwork/cache";

const identity = { game: "MTG", source: "TCGCSV", source_id: "123:NORMAL", language: "en", finish: "NORMAL", collector_number: "42" };
const card = { object: "card", tcgplayer_id: 123, lang: "en", collector_number: "42", finishes: ["nonfoil"], games: ["paper"], image_uris: { normal: "https://cards.scryfall.io/normal/front/a/b/abc.jpg" } };
const cfg = { endpoint: "http://storage:9000", bucket: "cardalog-artwork", region: "us-east-1", accessKeyId: "art", secretAccessKey: "secret", userAgent: "Cardalog test", productIds: new Set(["123"]) };

describe("artwork", () => {
  it("requires exact TCGplayer product, finish, collector and language", () => {
    expect(matchScryfall(identity, card)).toBe(card.image_uris.normal);
    for (const mismatch of [{tcgplayer_id: 124}, {lang: "ja"}, {collector_number: "43"}, {finishes: ["foil"]}, {games: ["arena"]}]) expect(matchScryfall(identity, {...card, ...mismatch})).toBeNull();
    expect(matchScryfall({...identity, game: "POKEMON"}, card)).toBeNull();
    expect(matchScryfall({...identity, source_id: "123:FOIL"}, card)).toBeNull();
    expect(matchScryfall(identity, {...card, image_uris: {normal: "https://untrusted.example/card.jpg"}})).toBeNull();
  });
  it("defaults to disabled and requires separate bucket credentials and approval", () => {
    expect(artworkConfig({})).toBeNull();
    expect(artworkConfig({ARTWORK_PROVIDER: "SCRYFALL"})).toBeNull();
    expect(artworkKey(identity)).toBe("scryfall/v1/123/NORMAL/en/42.jpg");
  });
  it("accepts more than 500 reviewed products without approving other IDs", () => {
    const env = {ARTWORK_PROVIDER: "SCRYFALL", ARTWORK_APPROVAL_REF: "reviewed", ARTWORK_USER_AGENT: "Cardalog test", ARTWORK_S3_ENDPOINT: cfg.endpoint, ARTWORK_S3_BUCKET: cfg.bucket, ARTWORK_S3_ACCESS_KEY: cfg.accessKeyId, ARTWORK_S3_SECRET_KEY: cfg.secretAccessKey};
    const ids = Array.from({length: 3000}, (_, i) => String(100000 + i));
    const config = artworkConfig({...env, ARTWORK_SCRYFALL_PRODUCT_IDS: ids.join(",")});
    expect(config?.productIds.size).toBe(3000);
    expect(config?.productIds.has("102999")).toBe(true);
    expect(config?.productIds.has("103000")).toBe(false);
    expect(artworkConfig({...env, ARTWORK_SCRYFALL_PRODUCT_IDS: [...ids, "*"].join(",")})).toBeNull();
    expect(artworkConfig({...env, ARTWORK_SCRYFALL_PRODUCT_IDS: Array.from({length: 5001}, (_, i) => String(i + 1)).join(",")})).toBeNull();
    expect(artworkConfig({...env, ARTWORK_SCRYFALL_PRODUCT_IDS: Array.from({length: 3000}, (_, i) => String(1000000000000000 + i)).join(",")})).toBeNull();
  });
  it("serves cache hits without contacting the provider", async () => {
    const calls: string[] = [];
    const bytes = Uint8Array.from([255,216,255,217]);
    const cache = new ArtworkCache(cfg, async (url) => { calls.push(String(url)); return new Response(bytes, {headers: {"content-type":"image/jpeg"}}); });
    expect(await cache.get(identity)).toEqual(bytes);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain("/cardalog-artwork/scryfall/v1/123/NORMAL/en/42.jpg?");
  });
  it("does not read or fetch an unreviewed product", async () => {
    let calls = 0;
    const cache = new ArtworkCache(cfg, async () => { calls++; return new Response(null,{status:404}); });
    expect(await cache.get({...identity, source_id: "456:NORMAL"})).toBeNull();
    expect(calls).toBe(0);
  });
  it("does not fill a grid cache miss", async () => {
    let calls = 0;
    const cache = new ArtworkCache(cfg, async () => { calls++; return new Response(null,{status:404}); });
    expect(await cache.get(identity, false)).toBeNull();
    expect(calls).toBe(1);
  });
  it("downloads only allowlisted exact images and stores before serving", async () => {
    const calls: string[] = [];
    const bytes = Uint8Array.from([255,216,255,217]);
    const cache = new ArtworkCache(cfg, async (url, init) => {
      calls.push(`${init?.method ?? "GET"} ${String(url)}`);
      if (calls.length === 1) return new Response(null,{status:404});
      if (calls.length === 2) return Response.json(card);
      if (calls.length === 3) return new Response(bytes,{headers:{"content-type":"image/jpeg"}});
      return new Response(null,{status:200});
    });
    expect(await cache.get(identity)).toEqual(bytes);
    expect(calls).toHaveLength(4);
    expect(calls[1]).toBe("GET https://api.scryfall.com/cards/tcgplayer/123");
    expect(calls[3]).toContain("PUT http://storage:9000/cardalog-artwork/");
  });
});
