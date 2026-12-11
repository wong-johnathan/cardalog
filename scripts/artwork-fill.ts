import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { IdSchema } from "../src/contracts/common";

// Operator-only helper; all actual provider approval, scope, cache and miss
// throttling remain in the running web process. No bypass or direct provider IO.
export async function fillArtworkBatch(base: string, ids: readonly string[], fetcher: typeof fetch = fetch, pause: (ms: number) => Promise<void> = delay) {
  const url = new URL(base);
  if ((url.protocol !== "https:" && !(url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))) || url.username || url.password || url.pathname !== "/" || url.search || url.hash) throw new Error("Provide the Cardalog origin (HTTPS or local HTTP)");
  if (!ids.length || ids.length > 20 || new Set(ids).size !== ids.length || ids.some(id => !IdSchema.safeParse(id).success)) throw new Error("Provide 1–20 unique reviewed variant UUIDs");
  const results: {id:string; status:"available"|"unavailable"|"error"}[] = [];
  for (const id of ids) {
    if (results.length) await pause(1100);
    try {
      const response = await fetcher(`${url.origin}/api/catalogue/cards/${id}/art?fill=1`, {redirect:"error",cache:"no-store",signal:AbortSignal.timeout(30_000)});
      const type = response.headers.get("content-type");
      const status = response.status === 404 ? "unavailable" : response.ok && (type === "image/jpeg" || type === "image/png") ? "available" : "error";
      await response.body?.cancel();
      results.push({id,status});
    } catch { results.push({id,status:"error"}); }
  }
  return results;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [origin, ...ids] = process.argv.slice(2);
    if (!origin) throw new Error("Usage: pnpm artwork:fill <Cardalog origin> <variant UUID> ...");
    const result = await fillArtworkBatch(origin,ids);
    console.log(JSON.stringify(result,undefined,2));
    if (result.some(row => row.status !== "available")) process.exitCode=1;
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Artwork batch failed");
    process.exitCode=1;
  }
}