import { presignOperation, presignPut, type PresignConfig } from "../photos/s3";
import { createHash } from "node:crypto";
import { extraProviderSettings, extraTarget, matchExtra, type ExtraTarget, type ExtraProvider } from "./providers";

export type ArtworkIdentity = { game: string; source: string; source_id: string; language: string; finish: string; collector_number: string; name?: string; set_code?: string; attributes?: Record<string, unknown> };
type Config = PresignConfig & { userAgent: string; productIds: ReadonlySet<string>; mappings?: ReadonlyMap<ExtraProvider, ReadonlyMap<string, string>> };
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
  if (!env.ARTWORK_S3_ENDPOINT || !env.ARTWORK_S3_ACCESS_KEY || !env.ARTWORK_S3_SECRET_KEY || !env.ARTWORK_USER_AGENT?.trim()) return null;
  if (env.ARTWORK_S3_BUCKET !== "cardalog-artwork" || env.OBJECT_STORAGE_BUCKET === env.ARTWORK_S3_BUCKET || env.OBJECT_STORAGE_ACCESS_KEY_ID === env.ARTWORK_S3_ACCESS_KEY || env.OBJECT_STORAGE_SECRET_ACCESS_KEY === env.ARTWORK_S3_SECRET_KEY) return null;
  const rawIds = env.ARTWORK_SCRYFALL_PRODUCT_IDS;
  // Bound both the entry count and the environment value before allocating.
  const ids = env.ARTWORK_PROVIDER === "SCRYFALL" && env.ARTWORK_APPROVAL_REF?.trim() && rawIds && rawIds.length <= 30000 ? rawIds.split(",") : [];
  const productIds = new Set(ids.length <= 5000 && ids.every(validId) ? ids : []);
  const mappings = new Map<ExtraProvider, ReadonlyMap<string, string>>();
  for (const [provider, setting] of Object.entries(extraProviderSettings)) {
    const raw = env[`ARTWORK_${setting.env}_PRODUCT_MAP`];
    if (!env[`ARTWORK_${setting.env}_APPROVAL_REF`]?.trim() || !raw || raw.length > 30000) continue;
    const entries = raw.split(",");
    if (entries.length > 5000) continue;
    const mapping = new Map<string, string>();
    for (const entry of entries) {
      const match = /^([1-9]\d{0,15}):([A-Z_]+)=([A-Za-z0-9_*-]+)$/.exec(entry);
      if (!match) break;
      const [, id, finish, locator] = match;
      if (!id || !finish || !locator || !validId(id) || !(setting.finishes as readonly string[]).includes(finish) || !setting.locator.test(locator) || mapping.has(`${id}:${finish}`)) break;
      mapping.set(`${id}:${finish}`, locator);
    }
    if (mapping.size === entries.length) mappings.set(provider as ExtraProvider, mapping);
  }
  if (!productIds.size && !mappings.size) return null;
  return { endpoint: env.ARTWORK_S3_ENDPOINT, bucket: env.ARTWORK_S3_BUCKET, region: env.ARTWORK_S3_REGION || "us-east-1", accessKeyId: env.ARTWORK_S3_ACCESS_KEY, secretAccessKey: env.ARTWORK_S3_SECRET_KEY, userAgent: env.ARTWORK_USER_AGENT, productIds, mappings };
}
function validId(id: string) { return /^[1-9]\d{0,15}$/.test(id) && Number.isSafeInteger(Number(id)); }
type ArtworkTarget = {key: string; contentType: "image/jpeg" | "image/png"; extra?: ExtraTarget};
export function artworkTarget(identity: ArtworkIdentity, cfg: Config): ArtworkTarget | null {
  const key = artworkKey(identity, cfg.productIds);
  if (key) return {key, contentType: "image/jpeg"};
  if (identity.source !== "TCGCSV" || identity.language !== "en" || !identity.name || !identity.set_code || !/^[A-Za-z0-9*][A-Za-z0-9_*/-]{0,99}$/.test(identity.collector_number)) return null;
  const match = /^([1-9]\d{0,15}):([A-Z_]+)$/.exec(identity.source_id);
  if (!match?.[1] || !validId(match[1]) || match[2] !== identity.finish) return null;
  for (const [provider, setting] of Object.entries(extraProviderSettings)) {
    if (identity.game !== setting.game) continue;
    const locator = cfg.mappings?.get(provider as ExtraProvider)?.get(identity.source_id);
    if (!locator || !setting.locator.test(locator) || !(setting.finishes as readonly string[]).includes(identity.finish)) return null;
    const extra = extraTarget(provider as ExtraProvider, locator);
    if (!extra) return null;
    const suffix = extra.contentType === "image/png" ? "png" : "jpg";
    const digest = createHash("sha256").update(JSON.stringify([locator, identity.set_code, identity.name, identity.collector_number, identity.attributes?.set_name])).digest("hex");
    return {key: `${provider}/v1/${match[1]}/${identity.finish}/en/${digest}.${suffix}`, contentType: extra.contentType, extra};
  }
  return null;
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
async function imageBytes(response: Response, type: ArtworkTarget["contentType"], limit: number) {
  if (response.headers.get("content-type")?.split(";")[0] !== type) { await response.body?.cancel(); return null; }
  const bytes = await bounded(response, limit);
  if (!bytes) return null;
  if (type === "image/jpeg") return bytes.length >= 4 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255 && bytes.at(-1) === 217 ? bytes : null;
  const pngHeader = [137,80,78,71,13,10,26,10], pngEnd = [0,0,0,0,73,69,78,68,174,66,96,130];
  return bytes.length >= 20 && pngHeader.every((byte, i) => bytes[i] === byte) && pngEnd.every((byte, i) => bytes[bytes.length - 12 + i] === byte) ? bytes : null;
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
  private metadata = new Map<string, {expires: number; data: unknown}>();
  constructor(private readonly cfg: Config, private readonly fetcher: typeof fetch = fetch) {}
  target(identity: ArtworkIdentity) { return artworkTarget(identity, this.cfg); }
  async get(identity: ArtworkIdentity, fill = true): Promise<Uint8Array | null> {
    const target = this.target(identity);
    if (!target) return null;
    const {key, extra, contentType} = target;
    const limit = extra ? 2 * 1024 * 1024 : maxBytes;
    const options = () => ({ redirect: "error" as const, signal: AbortSignal.timeout(5000), cache: "no-store" as const });
    try {
      const hit = await this.fetcher(presignOperation(this.cfg, "GET", key), options());
      if (hit.status !== 404) return await imageBytes(hit, contentType, limit);
      await hit.body?.cancel();
      if (!fill) return null;
      const now = Date.now();
      const day = new Date(now).toISOString().slice(0, 10);
      if (day !== this.day) { this.day = day; this.attempts = 0; }
      if (this.busy || this.attempts >= 20 || now - this.lastAttempt < 1000) return null;
      this.busy = true; this.attempts++; this.lastAttempt = now;
      try {
        const metaUrl = extra?.metadataUrl ?? `https://api.scryfall.com/cards/tcgplayer/${product(identity)}`;
        const remembered = this.metadata.get(metaUrl);
        let data: unknown;
        if (remembered && remembered.expires > now) data = remembered.data;
        else {
          const meta = await this.fetcher(metaUrl, {...options(), headers: {"User-Agent": this.cfg.userAgent, Accept: "application/json"}});
          const raw = await bounded(meta, extra?.metadataLimit ?? 128 * 1024);
          if (!raw) return null;
          data = JSON.parse(new TextDecoder().decode(raw));
          if (extra) {
            this.metadata.delete(metaUrl);
            if (this.metadata.size >= 4) this.metadata.delete(this.metadata.keys().next().value!);
            this.metadata.set(metaUrl, {expires: now + 24 * 60 * 60 * 1000, data});
          }
        }
        const url = extra ? matchExtra(identity, extra, data) : matchScryfall(identity, data);
        if (!url) return null;
        const image = await imageBytes(await this.fetcher(url, {...options(), headers: {"User-Agent": this.cfg.userAgent, Accept: contentType}}), contentType, limit);
        if (!image) return null;
        const upload = await this.fetcher(presignPut(this.cfg, key, contentType, limit).url, {...options(), method: "PUT", headers: {"Content-Type": contentType}, body: Buffer.from(image)});
        await upload.body?.cancel();
        return upload.ok ? image : null;
      } finally { this.busy = false; }
    } catch { return null; }
  }
}
