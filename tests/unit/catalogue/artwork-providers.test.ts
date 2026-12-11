import { describe, expect, it, vi } from "vitest";
import { artworkConfig, ArtworkCache, artworkTarget } from "../../../src/server/artwork/cache";

const env = { ARTWORK_USER_AGENT: "Cardalog test", ARTWORK_S3_ENDPOINT: "http://storage:9000", ARTWORK_S3_BUCKET: "cardalog-artwork", ARTWORK_S3_ACCESS_KEY: "art", ARTWORK_S3_SECRET_KEY: "test-secret" };
const lorcana = { game: "LORCANA", source: "TCGCSV", source_id: "494102:NORMAL", language: "en", finish: "NORMAL", collector_number: "1/204", name: "Ariel - On Human Legs", set_code: "123", attributes: {set_name: "The First Chapter"} };
const lorImage = "https://api.lorcana.ravensburger.com/images/en/set1/1_f713db8c34028061e24b4dc3933965b143dcff56.jpg";
const lorCard = { externalLinks: {tcgPlayerId: 494102}, fullIdentifier: "1/204 • EN • 1", fullName: lorcana.name, number: 1, foilTypes: ["None", "Silver"], images: {thumbnail: lorImage} };
const jpeg = Uint8Array.from([255,216,255,217]);
const cfg = () => artworkConfig({...env, ARTWORK_LORCANAJSON_APPROVAL_REF: "reviewed", ARTWORK_LORCANAJSON_PRODUCT_MAP: "494102:NORMAL=1"})!;

describe("LorcanaJSON artwork", () => {
  it("opts in independently and never admits unapproved variants", () => {
    expect(artworkConfig(env)).toBeNull();
    expect(artworkConfig({...env, ARTWORK_LORCANAJSON_PRODUCT_MAP: "494102:NORMAL=1"})).toBeNull();
    expect(artworkTarget(lorcana, cfg())?.key).toContain("lorcanajson/v1/494102/NORMAL/en/");
    expect(artworkTarget({...lorcana, source_id: "494102:FOIL", finish: "FOIL"}, cfg())).toBeNull();
    expect(artworkTarget({...lorcana, language: "fr"}, cfg())).toBeNull();
    expect(artworkConfig({...env, ARTWORK_LORCANAJSON_APPROVAL_REF: "reviewed", ARTWORK_LORCANAJSON_PRODUCT_MAP: "494102:NORMAL=../1"})).toBeNull();
  });
  it("matches exact provider product and card number before caching", async () => {
    const calls: string[] = [];
    const cache = new ArtworkCache(cfg(), async (url, init) => {
      calls.push(`${init?.method ?? "GET"} ${url}`);
      if (calls.length === 1) return new Response(null, {status:404});
      if (calls.length === 2) return Response.json({code:"1", cards:[lorCard]});
      if (calls.length === 3) return new Response(jpeg, {headers:{"Content-Type":"image/jpeg"}});
      return new Response(null, {status:200});
    });
    expect(await cache.get(lorcana)).toEqual(jpeg);
    expect(calls[1]).toBe("GET https://lorcanajson.org/files/current/en/sets/setdata.1.json");
    expect(calls[2]).toBe(`GET ${lorImage}`);
    expect(calls[3]).toContain("PUT http://storage:9000/cardalog-artwork/lorcanajson/v1/");
  });
  it.each([{externalLinks:{tcgPlayerId: 494103}}, {fullIdentifier:"2/204 • EN • 1"}, {fullIdentifier:"1/204 • FR • 1"}, {foilTypes:["Silver"]}, {images:{thumbnail:"https://example.org/image.jpg"}}])("rejects mismatched metadata %j", async mismatch => {
    let count=0;
    const cache=new ArtworkCache(cfg(), async () => ++count===1 ? new Response(null,{status:404}) : Response.json({code:"1", cards:[{...lorCard,...mismatch}]}));
    expect(await cache.get(lorcana)).toBeNull();
    expect(count).toBe(2);
  });
});

const pokemon = { game: "POKEMON", source: "TCGCSV", source_id: "509637:NORMAL", language: "en", finish: "NORMAL", collector_number: "001/197", name: "Oddish", set_code: "123", attributes: {set_name: "Obsidian Flames"} };
const pokeCard = {id:"sv03-001", localId:"001", name:"Oddish", set:{id:"sv03", name:"Obsidian Flames", cardCount:{official:197,total:230}}, image:"https://assets.tcgdex.net/en/sv/sv03/001", variants_detailed:[{type:"normal", size:"standard", thirdParty:{tcgplayer:509637}}, {type:"reverse",size:"standard",thirdParty:{tcgplayer:509637}}]};
const pokeCfg = () => artworkConfig({...env, ARTWORK_TCGDEX_APPROVAL_REF:"reviewed", ARTWORK_TCGDEX_PRODUCT_MAP:"509637:NORMAL=sv03-001,509637:REVERSE_HOLOFOIL=sv03-001"})!;
describe("TCGdex artwork", () => {
  it("fetches exact English card detail and checks product and finish", async () => {
    const calls:string[]=[];
    const cache=new ArtworkCache(pokeCfg(), async (url, init) => {
      calls.push(`${init?.method ?? "GET"} ${url}`);
      if(calls.length===1) return new Response(null,{status:404});
      if(calls.length===2) return Response.json(pokeCard);
      if(calls.length===3) return new Response(jpeg,{headers:{"Content-Type":"image/jpeg"}});
      return new Response(null,{status:200});
    });
    expect(await cache.get(pokemon)).toEqual(jpeg);
    expect(calls[1]).toBe("GET https://api.tcgdex.net/v2/en/cards/sv03-001");
    expect(calls[2]).toBe("GET https://assets.tcgdex.net/en/sv/sv03/001/low.jpg");
    expect(calls[3]).toContain("PUT http://storage:9000/cardalog-artwork/tcgdex/v1/");
  });
  it.each([{id:"sv03-002"},{localId:"002"},{variants_detailed:[{type:"normal",size:"standard",thirdParty:{tcgplayer:1}}]},{variants_detailed:[{type:"reverse",size:"standard",thirdParty:{tcgplayer:509637}}]},{variants_detailed:[{type:"normal",size:"standard",stamp:["1st-edition"],thirdParty:{tcgplayer:509637}}]},{image:"https://assets.tcgdex.net/fr/sv/sv03/001"}])("rejects mismatched metadata %j",async mismatch=>{
    let count=0;
    const cache=new ArtworkCache(pokeCfg(),async()=>++count===1?new Response(null,{status:404}):Response.json({...pokeCard,...mismatch}));
    expect(await cache.get(pokemon)).toBeNull();
    expect(count).toBe(2);
  });
});

const rift = {game:"RIFTBOUND", source:"TCGCSV", source_id:"12345:NORMAL", language:"en", finish:"NORMAL", name:"Blazing Scorcher", collector_number:"001/298", set_code:"123", attributes:{set_name:"Origins"}};
const riftImage = "https://cmsassets.rgpub.io/sanity/images/dsfx7636/game_data_live/15ed971e4029a92b362a81ccadf309fb81e40b81-744x1039.png?accountingTag=RB";
const riftCard = {id:"ogn-001-298", public_code:"OGN-001/298", display_name:"Blazing Scorcher", set:{id:"OGN",name:"Origins"}, image:{url:riftImage}};
const png = Uint8Array.from([137,80,78,71,13,10,26,10,0,0,0,0,73,69,78,68,174,66,96,130]);
const riftCfg = () => artworkConfig({...env, ARTWORK_RIFTBOUND_APPROVAL_REF:"reviewed",ARTWORK_RIFTBOUND_PRODUCT_MAP:"12345:NORMAL=ogn-001-298"})!;
describe("Riftbound gallery artwork",()=>{
  it("caches the manually crosswalked printing as PNG",async()=>{
    const calls:string[]=[];
    const cache=new ArtworkCache(riftCfg(),async(url,init)=>{
      calls.push(`${init?.method??"GET"} ${url}`);
      if(calls.length===1)return new Response(null,{status:404});
      if(calls.length===2)return Response.json({schema_version:1,locale:"en_US",cards:[riftCard]});
      if(calls.length===3)return new Response(png,{headers:{"Content-Type":"image/png"}});
      expect(init?.headers).toEqual({"Content-Type":"image/png"});
      return new Response(null,{status:200});
    });
    expect(artworkTarget(rift,riftCfg())?.contentType).toBe("image/png");
    expect(await cache.get(rift)).toEqual(png);
    expect(calls[1]).toContain("riftbound-card-data/main/data/cards.json");
    expect(calls[2]).toBe(`GET ${riftImage}`);
    expect(calls[3]).toContain("PUT http://storage:9000/cardalog-artwork/riftbound/v1/");
  });
  it.each([{id:"ogn-002-298"},{public_code:"OGN-002/298"},{set:{id:"OGN",name:"Other"}},{display_name:"Other"},{image:{url:"https://example.org/card.png"}}])("rejects mismatched gallery data %j",async mismatch=>{
    let count=0;
    const cache=new ArtworkCache(riftCfg(),async()=>++count===1?new Response(null,{status:404}):Response.json({schema_version:1,locale:"en_US",cards:[{...riftCard,...mismatch}]}));
    expect(await cache.get(rift)).toBeNull();
    expect(count).toBe(2);
  });
});

describe("shared bounded fill", () => {
  it("reuses set metadata for a second reviewed product and never fills on a grid request", async () => {
    const second = {...lorcana, source_id:"494103:NORMAL", collector_number:"2/204", name:"Second"};
    const config = artworkConfig({...env, ARTWORK_LORCANAJSON_APPROVAL_REF:"reviewed", ARTWORK_LORCANAJSON_PRODUCT_MAP:"494102:NORMAL=1,494103:NORMAL=1"})!;
    const calls: string[]=[];
    const cache = new ArtworkCache(config, async (url, init) => {
      const href = String(url); calls.push(href);
      if(init?.method==="PUT") return new Response(null,{status:200});
      if(href.includes("storage:9000")) return new Response(null,{status:404});
      if(href.includes("lorcanajson.org")) return Response.json({code:"1",cards:[lorCard,{...lorCard,externalLinks:{tcgPlayerId:494103},fullIdentifier:"2/204 • EN • 1",fullName:"Second"}]});
      return new Response(jpeg,{headers:{"Content-Type":"image/jpeg"}});
    });
    vi.useFakeTimers();
    try {
      expect(await cache.get(lorcana,false)).toBeNull();
      expect(calls).toHaveLength(1);
      expect(await cache.get(lorcana)).toEqual(jpeg);
      expect(await cache.get(second)).toBeNull();
      vi.setSystemTime(Date.now()+1100);
      expect(await cache.get(second)).toEqual(jpeg);
      expect(calls.filter(url=>url.includes("lorcanajson.org"))).toHaveLength(1);
    } finally { vi.useRealTimers(); }
  });
  it("does not fetch an ambiguous duplicate product, or upload non-image content", async () => {
    let calls=0;
    const duplicate = new ArtworkCache(cfg(), async()=>++calls===1?new Response(null,{status:404}):Response.json({code:"1",cards:[lorCard,lorCard]}));
    expect(await duplicate.get(lorcana)).toBeNull();
    expect(calls).toBe(2);
    calls=0;
    const invalid = new ArtworkCache(cfg(), async()=>++calls===1?new Response(null,{status:404}):calls===2?Response.json({code:"1",cards:[lorCard]}):new Response("not JPEG",{headers:{"Content-Type":"image/jpeg"}}));
    expect(await invalid.get(lorcana)).toBeNull();
    expect(calls).toBe(3);
  });
  it("stops after 20 misses per UTC day shared across providers", async () => {
    let metadataCalls=0;
    const config=artworkConfig({...env,ARTWORK_LORCANAJSON_APPROVAL_REF:"reviewed",ARTWORK_LORCANAJSON_PRODUCT_MAP:"494102:NORMAL=1",ARTWORK_TCGDEX_APPROVAL_REF:"reviewed",ARTWORK_TCGDEX_PRODUCT_MAP:"509637:NORMAL=sv03-001"})!;
    const cache=new ArtworkCache(config, async url=>{
      if(!String(url).includes("storage:9000")) metadataCalls++;
      return new Response(null,{status:404});
    });
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-11T00:00:00Z"));
      for(let i=0;i<21;i++){ await cache.get(i%2 ? pokemon : lorcana); vi.setSystemTime(Date.now()+1100); }
      expect(metadataCalls).toBe(20);
      vi.setSystemTime(new Date("2026-12-12T00:00:00Z"));
      await cache.get(pokemon);
      expect(metadataCalls).toBe(21);
    } finally {vi.useRealTimers();}
  });
});
