import { presignOperation, presignPut, type PresignConfig } from "../photos/s3";

export type ArtworkIdentity = { game: string; source: string; source_id: string; language: string; finish: string; collector_number: string };
type Config = PresignConfig & { userAgent: string; productIds: ReadonlySet<string> };
const maxBytes = 512 * 1024;
const finishMap: Record<string, string> = { NORMAL: "nonfoil", FOIL: "foil", ETCHED_FOIL: "etched" };
function product(identity: ArtworkIdentity) {
  if (identity.game !== "MTG" || identity.source !== "TCGCSV" || identity.language !== "en" || !Object.hasOwn(finishMap, identity.finish) || !/^[a-zA-Z0-9_-]{1,100}$/.test(identity.collector_number)) return null;
  const match = /^([1-9]\d{0,15}):([A-Z_]+)$/.exec(identity.source_id);
  return match && match[2] === identity.finish && Number.isSafeInteger(Number(match[1])) ? match[1] : null;
}
export function artworkKey(identity: ArtworkIdentity, approved?: ReadonlySet<string>) {
  const id = product(identity);
  return id && (!approved || approved.has(id)) ? `scryfall/v1/${id}/${identity.finish}/en/${identity.collector_number}.jpg` : null;
}
export function artworkConfig(env: Record<string, string | undefined>): Config | null {
  if (env.ARTWORK_PROVIDER !== "SCRYFALL" || !env.ARTWORK_APPROVAL_REF?.trim() || !env.ARTWORK_S3_ENDPOINT || !env.ARTWORK_S3_ACCESS_KEY || !env.ARTWORK_S3_SECRET_KEY || !env.ARTWORK_USER_AGENT?.trim()) return null;
  if (env.ARTWORK_S3_BUCKET !== "cardalog-artwork" || env.OBJECT_STORAGE_BUCKET === env.ARTWORK_S3_BUCKET || env.OBJECT_STORAGE_ACCESS_KEY_ID === env.ARTWORK_S3_ACCESS_KEY || env.OBJECT_STORAGE_SECRET_ACCESS_KEY === env.ARTWORK_S3_SECRET_KEY) return null;
  const rawIds = env.ARTWORK_SCRYFALL_PRODUCT_IDS;
  // Bound both the entry count and the environment value before allocating.
  if (!rawIds || rawIds.length > 30000) return null;
  const ids = rawIds.split(",");
  if (ids.length > 5000 || ids.some(id => !/^[1-9]\d{0,15}$/.test(id) || !Number.isSafeInteger(Number(id)))) return null;
  return { endpoint: env.ARTWORK_S3_ENDPOINT, bucket: env.ARTWORK_S3_BUCKET, region: env.ARTWORK_S3_REGION || "us-east-1", accessKeyId: env.ARTWORK_S3_ACCESS_KEY, secretAccessKey: env.ARTWORK_S3_SECRET_KEY, userAgent: env.ARTWORK_USER_AGENT, productIds: new Set(ids) };
}
export function matchScryfall(identity: ArtworkIdentity, value: unknown): string | null {
  const id = product(identity);
  if (!id || !value || typeof value !== "object") return null;
  const row = value as Record<string, unknown>;
  if (row.object !== "card" || row.lang !== identity.language || row.collector_number !== identity.collector_number || row[identity.finish === "ETCHED_FOIL" ? "tcgplayer_etched_id" : "tcgplayer_id"] !== Number(id) || !Array.isArray(row.finishes) || !row.finishes.includes(finishMap[identity.finish]) || !Array.isArray(row.games) || !row.games.includes("paper")) return null;
  const url = (row.image_uris as Record<string, unknown> | undefined)?.normal;
  if (typeof url !== "string") return null;
  try {
    const parsed = new URL(url);
    return parsed.origin === "https://cards.scryfall.io" && !parsed.username && !parsed.password && !parsed.hash && /^\/normal\/front\/[a-f0-9]\/[a-f0-9]\/[a-zA-Z0-9-]+\.jpg$/.test(parsed.pathname) ? parsed.href : null;
  } catch { return null; }
}
async function bounded(response: Response, limit: number) {
  if (!response.ok || !response.body || Number(response.headers.get("content-length")) > limit) { await response.body?.cancel(); return null; }
  const reader = response.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const {done, value} = await reader.read();
      if (done) break;
      size += value.length;
      if (size > limit) { await reader.cancel(); return null; }
      parts.push(value);
    }
  } finally { reader.releaseLock(); }
  return new Uint8Array(Buffer.concat(parts));
}
async function jpeg(response: Response) {
  if (response.headers.get("content-type")?.split(";")[0] !== "image/jpeg") { await response.body?.cancel(); return null; }
  const bytes = await bounded(response, maxBytes);
  return bytes && bytes.length >= 4 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255 && bytes.at(-1) === 217 ? bytes : null;
}
// One instance per web process. No queue of provider work, no retry storm.
// At most 20 misses/day/process and one attempt every second; ordinary browsing
// remains cache-only when the budget is exhausted. Do not scale this process
// or repeatedly restart it to bypass the budget.
export class ArtworkCache {
  private busy = false;
  private lastAttempt = 0;
  private day = "";
  private attempts = 0;
  constructor(private readonly cfg: Config, private readonly fetcher: typeof fetch = fetch) {}
  async get(identity: ArtworkIdentity, fill = true): Promise<Uint8Array | null> {
    const key = artworkKey(identity, this.cfg.productIds);
    if (!key) return null;
    const options = () => ({ redirect: "error" as const, signal: AbortSignal.timeout(5000), cache: "no-store" as const });
    try {
      const hit = await this.fetcher(presignOperation(this.cfg, "GET", key), options());
      if (hit.status !== 404) return await jpeg(hit);
      await hit.body?.cancel();
      if (!fill) return null;
      const now = Date.now();
      const day = new Date(now).toISOString().slice(0, 10);
      if (day !== this.day) { this.day = day; this.attempts = 0; }
      if (this.busy || this.attempts >= 20 || now - this.lastAttempt < 1000) return null;
      this.busy = true; this.attempts++; this.lastAttempt = now;
      try {
        const meta = await this.fetcher(`https://api.scryfall.com/cards/tcgplayer/${product(identity)}`, {...options(), headers: {"User-Agent": this.cfg.userAgent, Accept: "application/json"}});
        const raw = await bounded(meta, 128 * 1024);
        if (!raw) return null;
        const url = matchScryfall(identity, JSON.parse(new TextDecoder().decode(raw)));
        if (!url) return null;
        const image = await jpeg(await this.fetcher(url, {...options(), headers: {"User-Agent": this.cfg.userAgent, Accept: "image/jpeg"}}));
        if (!image) return null;
        const upload = await this.fetcher(presignPut(this.cfg, key, "image/jpeg", maxBytes).url, {...options(), method: "PUT", headers: {"Content-Type": "image/jpeg"}, body: Buffer.from(image)});
        await upload.body?.cancel();
        return upload.ok ? image : null;
      } finally { this.busy = false; }
    } catch { return null; }
  }
}
