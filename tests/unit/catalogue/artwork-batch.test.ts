import { expect, it, vi } from "vitest";
import { fillArtworkBatch } from "../../../scripts/artwork-fill";
const ids = Array.from({length:21},(_,i)=>`00000000-0000-4000-8000-${String(i+1).padStart(12,"0")}`);
it("fills at most 20 explicit variants sequentially through the existing route",async()=>{
  const fetcher=vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(null,{status:200,headers:{"Content-Type":"image/jpeg"}})).mockResolvedValueOnce(new Response(null,{status:404}));
  const pause=vi.fn(async()=>{});
  expect(await fillArtworkBatch("http://127.0.0.1:3000",ids.slice(0,2),fetcher,pause)).toEqual([{id:ids[0],status:"available"},{id:ids[1],status:"unavailable"}]);
  expect(fetcher.mock.calls.map(c=>String(c[0]))).toEqual(ids.slice(0,2).map(id=>`http://127.0.0.1:3000/api/catalogue/cards/${id}/art?fill=1`));
  expect(pause).toHaveBeenCalledExactlyOnceWith(1100);
  expect(fetcher.mock.calls.every(c=>c[1]?.redirect==="error")).toBe(true);
});
it("rejects malformed, duplicate and oversized batches before networking",async()=>{
  const fetcher=vi.fn<typeof fetch>();
  for(const input of [ids, [ids[0]!,ids[0]!],["bad"],[]]) await expect(fillArtworkBatch("http://127.0.0.1:3000",input,fetcher)).rejects.toThrow();
  expect(fetcher).not.toHaveBeenCalled();
});