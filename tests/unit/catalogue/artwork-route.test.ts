import { afterEach, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
const query = vi.hoisted(() => vi.fn());
vi.mock("../../../src/server/catalogue/runtime", () => ({getCatalogueDb: () => ({$queryRawUnsafe: query})}));
import { publicCard } from "../../../src/server/catalogue/projection";
import { CardArtwork } from "../../../src/components/catalogue/CardArtwork";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

const id = "00000000-0000-4000-8000-000000000001";
const record = {id, card_id:id, printing_id:id, game:"RIFTBOUND" as const, name:"Blazing Scorcher", set_code:"123", collector_number:"001/298", language:"en", finish:"NORMAL", is_promo:false, release_date:null, source:"TCGCSV", source_id:"12345:NORMAL", attributes:{set_name:"Origins"}, faces:[]};
const png = Uint8Array.from([137,80,78,71,13,10,26,10,0,0,0,0,73,69,78,68,174,66,96,130]);
function configure() {
  for (const [key,value] of Object.entries({ARTWORK_USER_AGENT:"Cardalog test", ARTWORK_S3_ENDPOINT:"http://storage:9000", ARTWORK_S3_BUCKET:"cardalog-artwork", ARTWORK_S3_ACCESS_KEY:"art", ARTWORK_S3_SECRET_KEY:"test-secret", ARTWORK_RIFTBOUND_APPROVAL_REF:"reviewed", ARTWORK_RIFTBOUND_PRODUCT_MAP:"12345:NORMAL=ogn-001-298"})) vi.stubEnv(key,value);
}
afterEach(()=>{vi.unstubAllEnvs();vi.unstubAllGlobals();query.mockReset();vi.resetModules();});
it("projects only opted-in actual card variants and serves cached PNG through the live scoped route",async()=>{
  configure();
  expect(publicCard(record).art).toEqual({url:`/api/catalogue/cards/${id}/art`,reason:null});
  expect(publicCard({...record,source_id:"12346:NORMAL"}).art.url).toBeNull();
  expect(publicCard({...record,source:"SYNTHETIC:v1"}).art.url).toBeNull();
  query.mockResolvedValue([record]);
  const fetcher=vi.fn(async()=>new Response(png,{headers:{"Content-Type":"image/png"}}));
  vi.stubGlobal("fetch",fetcher);
  const {GET}=await import("../../../app/api/catalogue/cards/[id]/art/route");
  const response=await GET(new Request(`http://localhost/api/catalogue/cards/${id}/art`),{params:Promise.resolve({id})});
  expect(response.status).toBe(200);
  expect(response.headers.get("Content-Type")).toBe("image/png");
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(query.mock.calls[0]![0]).toContain("ProviderApproval");
  expect(query.mock.calls[0]![0]).not.toContain("c.game_code='MTG'");
  expect(query.mock.calls[0]![1]).toBe(id);
  expect(fetcher).toHaveBeenCalledTimes(1);
});
it.each([["MTG","Scryfall"],["LORCANA","LorcanaJSON"],["POKEMON","TCGdex"],["RIFTBOUND","Riot"]] as const)("uses correct attribution for %s",(game,label)=>{
  const html=renderToStaticMarkup(createElement(CardArtwork,{name:"Card",url:`/api/catalogue/cards/${id}/art`,game}));
  expect(html).toContain(label);
  if(game!=="MTG") expect(html).not.toContain("Scryfall");
});