import { describe, expect, it, vi } from "vitest";
import {
  TCGCSV_CATEGORY_IDS, TCGCSV_GAMES, TcgcsvClient, TcgcsvPageSchema,
  normalizeTcgcsvFinish, normalizeTcgcsvGroup, parseTcgcsvTimestamp, tcgcsvCents,
  type TcgcsvGame,
} from "../../../src/worker/ingestion/tcgcsv-adapter";

// Entirely authored finite provider-shaped fixtures. No real feed rows are
// checked into source control or emitted by these tests.
const group = {id:"31415",name:"Fictional Training Set"};
const observedAt = "2026-01-01T01:02:03.000Z";
const envelope = (results: unknown[]) => ({success:true,totalItems:results.length,errors:[],results});
const product = (
  game:TcgcsvGame, productId:number, name:string,
  fields:Record<string,string> = {}, extras:Record<string,unknown> = {},
) => ({
  productId, name, groupId:Number(group.id), categoryId:TCGCSV_CATEGORY_IDS[game],
  extendedData:Object.entries({Number:"007a/100",Rarity:"Common",...fields}).map(([name,value]) => ({name,value})),
  imageUrl:"https://unapproved.example.invalid/art.png", description:"Must not persist",
  ...extras,
});
const quote = (productId:number, subTypeName:string, marketPrice:number|null) => ({
  productId,subTypeName,marketPrice,midPrice:123.45,lowPrice:98.76,
});
const buildGroup = (game:TcgcsvGame, products:unknown[], quotes:unknown[]) =>
  normalizeTcgcsvGroup(game,group,products,quotes);
const page = (rows: unknown[], game: TcgcsvGame = "MTG") => ({
  source:"TCGCSV", game, cursor:"test:part:1", previous_cursor:null,
  observed_at:observedAt,snapshot_version:observedAt,
  mapping_version:"tcgcsv-v1",code_version:"TCGCSV-v1",rows,
});

describe("TCGCSV facts-only normalization", () => {
  it("keeps a product/finish distinct, drops raw descriptions/images and sorts stably", () => {
    const products = [
      product("MTG",512,"Synthetic Archivist",{"SubType":"Creature","Color":"White;Blue","Mana Value":"4","OracleText":"Do not persist"}),
      product("MTG",511,"Synthetic Archivist",{"SubType":"Creature","Rarity":"Rare","FlavorText":"Do not persist"}),
    ];
    const quotes = [
      quote(512,"Etched Foil",2.335), quote(511,"Normal",null), quote(512,"Normal",0),
      quote(512,"Foil",1.005),
    ];
    const result = buildGroup("MTG",products,quotes);
    expect(result.skipped).toBe(0);
    expect(result.rows.map(r=>[r.product_id,r.finish,r.market_price_cents])).toEqual([
      ["511","NORMAL",null],["512","ETCHED_FOIL","234"],["512","FOIL","101"],["512","NORMAL","0"],
    ]);
    expect(result.rows[1]).toEqual({
      product_id:"512",group_id:"31415",name:"Synthetic Archivist",set_name:group.name,
      collector_number:"007a/100",attributes:{rarity:"Common",type:"Creature",color:["White","Blue"],mana_value:4},
      finish:"ETCHED_FOIL",market_price_cents:"234",
    });
    expect(JSON.stringify(result)).not.toMatch(/Do not persist|example\.invalid|OracleText|midPrice/);
    expect(TcgcsvPageSchema.parse(page(result.rows))).toBeTruthy();
  });

  it("maps exact source fields for the other three game facets and never guesses a quote", () => {
    const pokemon = buildGroup("POKEMON",[
      product("POKEMON",91,"Synthetic Lake Creature",{"Card Type":"Water","Stage":"Stage 1"}),
    ],[quote(91,"Holofoil",4.20),quote(91,"Reverse Holofoil",null)]);
    expect(pokemon.rows.map(r=>[r.finish,r.market_price_cents])).toEqual([["HOLOFOIL","420"],["REVERSE_HOLOFOIL",null]]);
    expect(pokemon.rows[0]?.attributes).toEqual({rarity:"Common",type:"Water",element:"Water",stage:"Stage 1"});
    const lorcana = buildGroup("LORCANA",[
      product("LORCANA",92,"Synthetic Midnight Weaver",{"CardType":"Character","InkType":"Amethyst","InkwellIcononCard":"No"}),
    ],[quote(92,"Cold Foil",4)]);
    expect(lorcana.rows[0]?.attributes).toEqual({rarity:"Common",type:"Character",ink:"Amethyst",inkable:false});
    const riftbound = buildGroup("RIFTBOUND",[
      product("RIFTBOUND",93,"Synthetic Blade",{"Card Type":"Unit","Domain":"Fury;Mind","Energy Cost":"0","Description":"Do not persist"}),
    ],[quote(93,"Foil",4)]);
    expect(riftbound.rows[0]?.attributes).toEqual({rarity:"Common",type:"Unit",domain:["Fury","Mind"],energy:0});
    expect(TcgcsvPageSchema.safeParse(page(pokemon.rows,"POKEMON")).success).toBe(true);
    expect(TcgcsvPageSchema.safeParse(page(pokemon.rows,"LORCANA")).success).toBe(false);
    expect(TcgcsvPageSchema.safeParse(page(lorcana.rows,"LORCANA")).success).toBe(true);
    expect(TcgcsvPageSchema.safeParse(page(riftbound.rows,"RIFTBOUND")).success).toBe(true);
  });

  it("excludes sealed, code, foreign, contradictory and unqualified variants", () => {
    const products = [
      product("POKEMON",101,"Synthetic Booster Box"),
      product("POKEMON",102,"Code Card – Synthetic",{"Rarity":"Code Card"}),
      product("POKEMON",103,"Synthetic Card (Japanese)"),
      product("POKEMON",104,"Synthetic Card X",{"Language":"German"}),
      product("POKEMON",105,"Synthetic Collector Item",{"Number":"N/A"}),
      product("POKEMON",106,"Synthetic Card Y"),
      product("POKEMON",106,"Synthetic Other Y"),
      product("POKEMON",107,"Synthetic Card Z",{},{
        extendedData:[{name:"Number",value:"7"},{name:"Number",value:"8"},{name:"Rarity",value:"Common"}],
      }),
      product("POKEMON",108,"Synthetic Card AA"),
      product("POKEMON",109,"Synthetic Card AB"),
      product("POKEMON",110,"Synthetic Card AC"),
      product("POKEMON",111,"Synthetic Card AD",{}, {presaleInfo:{isPresale:true}}),
      product("POKEMON",112,"Synthetic Card AE"),
    ];
    const prices = [
      ...Array.from({length:7},(_,i)=>quote(101+i,"Normal",1.2)),
      quote(108,"Foil",1),quote(108,"Foil",2),quote(108,"1st Edition",3),quote(108,"Normal",1),
      quote(110,"Unknown Variant",7),
      quote(111,"Holofoil",12),quote(112,"Reverse Holofoil",2.56),
      quote(113,"Normal",5),
    ];
    const result = buildGroup("POKEMON",products,prices);
    expect(result.rows.map(r=>[r.product_id,r.finish,r.market_price_cents])).toEqual([
      ["108","NORMAL","100"],["111","HOLOFOIL",null],["112","REVERSE_HOLOFOIL","256"],
    ]);
    expect(result.skipped).toBeGreaterThan(10);
    const foreignGroup=normalizeTcgcsvGroup("POKEMON",{...group,name:"Japanese Fictional Season"},[product("POKEMON",101,"Synthetic Card")],[quote(101,"Normal",1)]);
    expect(foreignGroup.rows).toEqual([]);
  });

  it("rejects cross-category/group products, invalid prices, arbitrary DTO keys and excess rows",()=>{
    expect(()=>buildGroup("MTG",[product("LORCANA",1,"Synthetic")],[quote(1,"Normal",1)])).toThrow("TCGCSV_GROUP_MISMATCH");
    expect(()=>buildGroup("MTG",[product("MTG",1,"Synthetic",{}, {groupId:999})],[quote(1,"Normal",1)])).toThrow("TCGCSV_GROUP_MISMATCH");
    expect(()=>buildGroup("MTG",[product("MTG",1,"Synthetic")],[quote(1,"Normal",-1)])).toThrow("TCGCSV_SCHEMA");
    const rows=buildGroup("MTG",[product("MTG",1,"Synthetic")],[quote(1,"Normal",1)]).rows;
    expect(TcgcsvPageSchema.safeParse({...page(rows),synthetic:true}).success).toBe(false);
    expect(TcgcsvPageSchema.safeParse(page([{...rows[0],image_url:"https://example.invalid"}])).success).toBe(false);
    expect(TcgcsvPageSchema.safeParse(page(Array.from({length:101},()=>rows[0]))).success).toBe(false);
    expect(TcgcsvPageSchema.safeParse({...page(rows),snapshot_version:"wrong"}).success).toBe(false);
    expect(TcgcsvPageSchema.safeParse({...page(rows),snapshot_version:"invalid",observed_at:"invalid"}).success).toBe(false);
    expect(TcgcsvPageSchema.safeParse(page([{...rows[0],market_price_cents:"NaN"}])).success).toBe(false);
    expect(TcgcsvPageSchema.safeParse(page([])).success).toBe(true);
  });
});

describe("TCGCSV timestamps, amounts and finish identity",()=>{
  it("normalizes only valid UTC timestamps without changing their instant",()=>{
    expect(parseTcgcsvTimestamp("2026-01-01T01:02:03+0000\n",Date.parse("2026-01-02"))).toBe(observedAt);
    expect(parseTcgcsvTimestamp("2026-01-01T01:02:03.1+00:00",Date.parse("2026-01-02"))).toBe("2026-01-01T01:02:03.100Z");
    for (const bad of ["2026-02-30T01:02:03Z","2026-01-01T01:02:03+0800","2026-01-01","2027-03-01T00:00:00Z"])
      expect(()=>parseTcgcsvTimestamp(bad,Date.parse("2026-12-01"))).toThrow("TCGCSV_TIMESTAMP");
  });
  it("uses integer rounding and preserves missing vs actual zero",()=>{
    for (const [value,expected] of [[1.005,"101"],[1.0049,"100"],[0.005,"1"],[0.0049,"0"],[1e-7,"0"],[10_000_000,"1000000000"],[10_000_001,null],[0,"0"],[null,null],[-1,null]] as const)
      expect(tcgcsvCents(value)).toBe(expected);
    expect(normalizeTcgcsvFinish("1st Edition Holofoil")).toBe("FIRST_EDITION_HOLOFOIL");
    expect(normalizeTcgcsvFinish("Unlimited Normal")).toBe("UNLIMITED_NORMAL");
    expect(normalizeTcgcsvFinish("1st Edition")).toBeNull();
    expect(normalizeTcgcsvFinish("Unlimited")).toBeNull();
    expect(new Set(["Normal","Foil","Cold Foil","Etched Foil","Holofoil","Reverse Holofoil"].map(normalizeTcgcsvFinish)).size).toBe(6);
  });
});

describe("TCGCSV polite and bounded transport",()=>{
  it("uses fixed host, category, explicit User-Agent and queues requests with spacing",async()=>{
    const starts:number[]=[];
    const transport=vi.fn(async (url:RequestInfo|URL,init?:RequestInit)=>{
      starts.push(performance.now());
      expect(init?.method).toBe("GET");
      expect(init?.redirect).toBe("error");
      expect(init?.signal).toBeDefined();
      expect(new Headers(init?.headers).get("user-agent")).toMatch(/^Cardalog\//);
      const pathname=new URL(String(url)).pathname;
      expect(new URL(String(url)).origin).toBe("https://tcgcsv.com");
      if(pathname==="/last-updated.txt") return new Response("2026-01-01T01:02:03+0000");
      const matcher=/^\/tcgplayer\/(\d+)\/groups$/.exec(pathname);
      if(matcher) return Response.json(envelope([{groupId:Number(group.id),categoryId:Number(matcher[1]),name:group.name,imageUrl:"ignored"}]));
      if(pathname.endsWith("/products")) return Response.json(envelope([product("LORCANA",9,"Synthetic Example")]));
      if(pathname.endsWith("/prices")) return Response.json({success:true,totalItems:null,errors:[],results:[quote(9,"Cold Foil",1)]});
      throw new Error("Unexpected path");
    });
    const client=new TcgcsvClient(transport as typeof fetch);
    expect(await client.lastUpdated()).toBe(observedAt);
    const results=await Promise.all(TCGCSV_GAMES.map(game=>client.groups(game)));
    expect(results).toEqual(TCGCSV_GAMES.map(()=>[group]));
    expect(transport.mock.calls.slice(1,5).map(call=>call[0])).toEqual(TCGCSV_GAMES.map(game=>`https://tcgcsv.com/tcgplayer/${TCGCSV_CATEGORY_IDS[game]}/groups`));
    expect((await client.fetchGroup("LORCANA",group)).rows[0]?.market_price_cents).toBe("100");
    expect(transport.mock.calls.slice(-2).map(call=>call[0])).toEqual([
      "https://tcgcsv.com/tcgplayer/71/31415/products","https://tcgcsv.com/tcgplayer/71/31415/prices",
    ]);
    expect(starts.slice(1).every((time,i)=>time-starts[i]!>=100)).toBe(true);
    const calls=transport.mock.calls.length;
    await expect(client.fetchGroup("MTG",{name:"Invalid",id:"../89"})).rejects.toThrow();
    expect(transport.mock.calls.length).toBe(calls);
  });
  it("fails closed on oversized, malformed, failed, and mismatched responses",async()=>{
    const replies=[
      new Response("x",{headers:{"content-length":"999999999"}}),
      new Response("invalid json"),
      new Response("rate limit",{status:429}),
      Response.json(envelope([{groupId:1,categoryId:89,name:"Wrong Game"}])),
      Response.json({success:true,totalItems:2,errors:[],results:[{groupId:1,categoryId:1,name:"Short Result"}]}),
    ];
    const client=new TcgcsvClient(vi.fn(async()=>replies.shift()!) as typeof fetch);
    await expect(client.groups("MTG")).rejects.toThrow("TCGCSV_RESPONSE_LIMIT");
    await expect(client.groups("MTG")).rejects.toThrow("TCGCSV_JSON");
    await expect(client.groups("MTG")).rejects.toThrow("TCGCSV_RATE_LIMIT");
    await expect(client.groups("MTG")).rejects.toThrow("TCGCSV_GROUP_MISMATCH");
    await expect(client.groups("MTG")).rejects.toThrow("TCGCSV_SCHEMA");
  });
});
