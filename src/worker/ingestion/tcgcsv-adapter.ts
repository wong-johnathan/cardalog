import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";

/**
 * TCGCSV market-listed factual metadata + USD market observations only.
 * This module has no database privileges, source-approval switch, or provider
 * fallback. The worker must obtain per-game approval before calling it.
 * Raw product descriptions, rules text, image URLs, and prices other than
 * marketPrice are deliberately not retained or sent to the database.
 */
export const TCGCSV_GAMES = ["MTG", "POKEMON", "LORCANA", "RIFTBOUND"] as const;
export const TcgcsvGameSchema = z.enum(TCGCSV_GAMES);
export type TcgcsvGame = z.infer<typeof TcgcsvGameSchema>;
export const TCGCSV_CATEGORY_IDS: Readonly<Record<TcgcsvGame, number>> = Object.freeze({
  MTG: 1, POKEMON: 3, LORCANA: 71, RIFTBOUND: 89,
});
export const TCGCSV_FINISHES = [
  "NORMAL", "FOIL", "HOLOFOIL", "REVERSE_HOLOFOIL", "COLD_FOIL", "ETCHED_FOIL",
  "FIRST_EDITION_NORMAL", "FIRST_EDITION_HOLOFOIL", "UNLIMITED_NORMAL", "UNLIMITED_HOLOFOIL",
  "SHADOWLESS_NORMAL", "SHADOWLESS_HOLOFOIL",
] as const;
export const TcgcsvFinishSchema = z.enum(TCGCSV_FINISHES);
type TcgcsvFinish = z.infer<typeof TcgcsvFinishSchema>;

const finishMap: Readonly<Record<string, TcgcsvFinish>> = Object.freeze({
  normal: "NORMAL", foil: "FOIL", holofoil: "HOLOFOIL",
  "reverse holofoil": "REVERSE_HOLOFOIL", "cold foil": "COLD_FOIL",
  "etched foil": "ETCHED_FOIL", etched: "ETCHED_FOIL",
  "1st edition normal": "FIRST_EDITION_NORMAL", "first edition normal": "FIRST_EDITION_NORMAL",
  "1st edition holofoil": "FIRST_EDITION_HOLOFOIL", "first edition holofoil": "FIRST_EDITION_HOLOFOIL",
  "unlimited normal": "UNLIMITED_NORMAL", "unlimited holofoil": "UNLIMITED_HOLOFOIL",
  "shadowless normal": "SHADOWLESS_NORMAL", "shadowless holofoil": "SHADOWLESS_HOLOFOIL",
});
// Keep unqualified edition/finish names unavailable, not silently mapped to
// Normal or Foil. Aliases mapping to the same finish still trigger duplicate
// detection for the exact product.
export function normalizeTcgcsvFinish(raw: string): TcgcsvFinish | null {
  const key = raw.trim().toLowerCase().replace(/\s+/g, " ");
  return Object.hasOwn(finishMap, key) ? finishMap[key]! : null;
}

const numericId = z.string().regex(/^[1-9]\d{0,15}$/).refine(value => Number.isSafeInteger(Number(value)));
const boundedFact = z.string().min(1).max(300).refine(value => !/[\x00-\x1f\x7f<>]/.test(value) && value === value.trim());
const factValue = z.union([boundedFact, z.number().int().refine(Number.isSafeInteger), z.boolean(), z.array(boundedFact).min(1).max(20)]);
const attributes = z.strictObject({
  rarity: factValue.optional(), type: factValue.optional(),
  color: factValue.optional(), mana_value: factValue.optional(),
  element: factValue.optional(), stage: factValue.optional(),
  ink: factValue.optional(), inkable: factValue.optional(),
  domain: factValue.optional(), energy: factValue.optional(),
});
type TcgcsvAttributes = z.infer<typeof attributes>;
export const TcgcsvRowSchema = z.strictObject({
  product_id: numericId,
  group_id: numericId,
  name: boundedFact,
  set_name: boundedFact,
  collector_number: boundedFact.max(100),
  attributes,
  finish: TcgcsvFinishSchema,
  market_price_cents: z.string().regex(/^(?:0|[1-9]\d{0,9})$/).refine(v => Number(v) <= 1_000_000_000).nullable(),
});
export type TcgcsvRow = z.infer<typeof TcgcsvRowSchema>;
const supportedAttributes: Readonly<Record<TcgcsvGame, readonly string[]>> = {
  MTG: ["rarity", "type", "color", "mana_value"],
  POKEMON: ["rarity", "type", "element", "stage"],
  LORCANA: ["rarity", "type", "ink", "inkable"],
  RIFTBOUND: ["rarity", "type", "domain", "energy"],
};
export const TcgcsvPageSchema = z.strictObject({
  source: z.literal("TCGCSV"), game: TcgcsvGameSchema,
  cursor: z.string().min(1).max(80), previous_cursor: z.string().min(1).max(80).nullable(),
  observed_at: z.iso.datetime(), snapshot_version: z.string().min(1).max(100),
  mapping_version: z.literal("tcgcsv-v1"), code_version: z.literal("TCGCSV-v1"),
  rows: z.array(TcgcsvRowSchema).max(100),
}).superRefine((page, ctx) => {
  const ms = Date.parse(page.observed_at);
  if (!Number.isFinite(ms) || page.snapshot_version !== page.observed_at || page.observed_at !== new Date(ms).toISOString())
    ctx.addIssue({code: "custom", path: ["snapshot_version"], message: "Expected canonical UTC snapshot timestamp"});
  for (const row of page.rows) {
    if (Object.keys(row.attributes).some(key => !supportedAttributes[page.game].includes(key)))
      ctx.addIssue({code: "custom", path: ["rows"], message: "Unsupported game attribute"});
  }
});
export type TcgcsvPage = z.infer<typeof TcgcsvPageSchema>;
const internalGroup = z.strictObject({id: numericId, name: boundedFact});
export type TcgcsvGroup = z.infer<typeof internalGroup>;
export type TcgcsvGroupResult = { rows: TcgcsvRow[]; skipped: number };

// Upstream objects permit additional provider fields; only the consumed
// fields are validated and retained. The persisted row/page shape is strict.
const positiveSafeId = z.number().int().positive().refine(Number.isSafeInteger);
const GroupSchema = z.object({groupId: positiveSafeId, categoryId: positiveSafeId, name: boundedFact});
const ProductSchema = z.object({
  productId: positiveSafeId, categoryId: positiveSafeId, groupId: positiveSafeId,
  name: z.string().min(1).max(1000),
  extendedData: z.array(z.object({name: z.string().min(1).max(200), value: z.string().max(100_000).nullable()})).max(100).default([]),
  presaleInfo: z.object({isPresale: z.boolean().optional()}).nullish(),
});
const PriceSchema = z.object({
  productId: positiveSafeId,
  subTypeName: z.string().min(1).max(100),
  marketPrice: z.number().finite().nonnegative().nullable(),
});
type RawProduct = z.infer<typeof ProductSchema>;
type RawPrice = z.infer<typeof PriceSchema>;
function envelope<T extends z.ZodType>(schema: T) {
  return z.object({
    success: z.literal(true),
    totalItems: z.number().int().nonnegative().nullish(),
    errors: z.array(z.unknown()).length(0),
    results: z.array(schema).max(50_000),
  }).refine(v => v.totalItems == null || v.totalItems === v.results.length);
}
function providerParse<T extends z.ZodType>(schema: T, input: unknown): z.infer<T> {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new Error("TCGCSV_SCHEMA");
  return parsed.data;
}

export function parseTcgcsvTimestamp(raw: string, now = Date.now()): string {
  // The provider currently emits +0000; Z and +00:00 are equivalent.
  // Reject date rollover, non-UTC zones, missing seconds and future snapshots.
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,3}))?(?:Z|\+00:?00)$/.exec(raw.trim());
  if (!match) throw new Error("TCGCSV_TIMESTAMP");
  const canonical = `${match[1]}.${(match[2] ?? "").padEnd(3, "0")}Z`;
  const timestamp = Date.parse(canonical);
  if (!Number.isFinite(timestamp) || timestamp > now || new Date(timestamp).toISOString() !== canonical)
    throw new Error("TCGCSV_TIMESTAMP");
  return canonical;
}

// Decimal from JSON numeric input is converted via its decimal rendering and
// integer half-up rounding; never multiply binary floating point by 100.
export function tcgcsvCents(value: number | null): string | null {
  if (value === null || !Number.isFinite(value) || value < 0 || value > 10_000_000) return null;
  const match = /^(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(String(value));
  if (!match) return null;
  const integer = BigInt(match[1]! + (match[2] ?? ""));
  const power = 2 + Number(match[3] ?? 0) - (match[2]?.length ?? 0);
  let cents: bigint;
  if (power >= 0) cents = integer * 10n ** BigInt(power);
  else {
    const divisor = 10n ** BigInt(-power);
    cents = (integer + divisor / 2n) / divisor;
  }
  return cents <= 1_000_000_000n ? cents.toString() : null;
}

function cleanFact(value: string | null | undefined, max = 300): string | undefined {
  if (value == null) return;
  const clean = value.trim();
  if (clean && clean.length <= max && !/[\x00-\x1f\x7f<>]/.test(clean)) return clean;
}
function splitFact(value: string | undefined): string | string[] | undefined {
  if (!value) return;
  const components = value.split(";").map(v => v.trim());
  if (components.length > 20 || components.some(v => !cleanFact(v))) return;
  return components.length === 1 ? components[0] : [...new Set(components)];
}
function numberFact(value: string | undefined): number | undefined {
  if (value === undefined || !/^\d{1,6}$/.test(value)) return;
  const result = Number(value);
  if (Number.isSafeInteger(result)) return result;
}
// Explicit evidence only. Do not guess unqualified edition, language, grouping
// or sealed/single product categories from prices alone.
const foreignLanguage = /(?:\b(?:japanese|chinese|korean|german|french|italian|spanish|portuguese|russian|thai|indonesian)\s+(?:version|edition|language|cards?)\b|\((?:JP|JPN|CHN|KOR|GER|FRE|SPA|ITA|POR|RUS|THA|JAPANESE|CHINESE|KOREAN|GERMAN|FRENCH|ITALIAN|SPANISH|PORTUGUESE|RUSSIAN)\)|\[(?:JP|JPN|CHN|KOR|GER|FRE|SPA|ITA|POR|RUS|THA)\]|(?:^|\s+-\s+)(?:Japanese|Chinese|Korean|German|French|Italian|Spanish|Portuguese|Russian)\s*$|^(?:Japanese|Chinese|Korean|German|French|Italian|Spanish|Portuguese|Russian)\s+(?:Promo|Promos|Base Set|Singles|Cards|TCG)(?:\s|$))/i;
const foreignGroup = /\b(?:Japanese|Chinese|Korean|German|French|Italian|Spanish|Portuguese|Russian|Thai|Indonesian|Non-English)\b/i;
const nonSingle = /\b(?:code\s*cards?|digital\s*(?:code|download)|booster\s+(?:pack|box|display|bundle|case)|(?:play|draft|collector|set|theme|jumpstart)\s+booster(?:s)?\b|elite\s+trainer\s+box|fat\s+pack|sealed\s+(?:case|product|deck)|starter\s+(?:deck|kit|set)|deck\s+box|preconstructed\s+deck|structure\s+deck|battle\s+deck|theme\s+deck|collection\s+(?:box|bundle|case)|blister\s+pack|prerelease\s+(?:pack|kit)|gift\s+(?:set|box|bundle)|sleeves|playmat|deck\s+sleeves)\b/i;
const nonSingleType = /^(?:sealed(?: product)?|code cards?|digital|accessor(?:y|ies)|booster(?: pack| box| display)?|deck(?: box)?|bundle|kit|pack|sleeves|playmat)$/i;
const recognizedFields = new Set([
  "number","card number","collector number","rarity","language","card language","type","cardtype","card type","subtype",
  "color","colour","mana value","manavalue","converted mana cost","cmc","stage","element","energy type","inktype","ink type",
  "inkwellicononcard","inkable","domain","energy cost",
]);
function facts(product: RawProduct): Map<string, string> | null {
  const kept = new Map<string, string>();
  for (const {name, value} of product.extendedData) {
    const key = name.trim().toLowerCase();
    if (!recognizedFields.has(key)) continue;
    const clean = cleanFact(value);
    if (!clean) continue;
    if (kept.has(key) && kept.get(key) !== clean) return null;
    kept.set(key, clean);
  }
  return kept;
}
function oneFact(data: Map<string,string>, keys: readonly string[]): string | undefined {
  const values = new Set(keys.flatMap(key => data.has(key) ? [data.get(key)!] : []));
  return values.size === 1 ? [...values][0] : undefined;
}
function collectorNumber(data: Map<string,string>) {
  const raw = oneFact(data, ["number", "card number", "collector number"]);
  if (!raw || raw.length > 100 || !/\d/.test(raw) || !/^[\p{L}\p{N}#][\p{L}\p{N} ._/#\-]*$/u.test(raw))
    return;
  return raw;
}
const pokemonElements = new Set([
  "grass","fire","water","lightning","electric","psychic","fighting","darkness","metal","dragon","fairy","colorless",
]);
function factualAttributes(game: TcgcsvGame, data: Map<string,string>): TcgcsvAttributes {
  const attrs: TcgcsvAttributes = {};
  const rarity = data.get("rarity");
  if (rarity) attrs.rarity = rarity;
  const type = game === "MTG" ? (data.get("subtype") ?? oneFact(data, ["card type", "cardtype", "type"])) : oneFact(data, ["card type", "cardtype", "type"]);
  if (type) attrs.type = type;
  if (game === "MTG") {
    const color = splitFact(oneFact(data, ["color", "colour"]));
    if (color !== undefined) attrs.color = color;
    const manaValue = numberFact(oneFact(data, ["mana value","manavalue","converted mana cost","cmc"]));
    if (manaValue !== undefined) attrs.mana_value = manaValue;
  } else if (game === "POKEMON") {
    const element = oneFact(data, ["element","energy type"]);
    const elementFact = element ?? (type && pokemonElements.has(type.toLowerCase()) ? type : undefined);
    if (elementFact) attrs.element = elementFact;
    const stage = data.get("stage");
    if (stage) attrs.stage = stage;
  } else if (game === "LORCANA") {
    const ink = splitFact(oneFact(data, ["inktype", "ink type"]));
    if (ink !== undefined) attrs.ink = ink;
    const inkable = oneFact(data, ["inkwellicononcard","inkable"])?.toLowerCase();
    if (inkable === "yes" || inkable === "true") attrs.inkable = true;
    if (inkable === "no" || inkable === "false") attrs.inkable = false;
  } else if (game === "RIFTBOUND") {
    const domain = splitFact(data.get("domain"));
    if (domain !== undefined) attrs.domain = domain;
    const energy = numberFact(data.get("energy cost"));
    if (energy !== undefined) attrs.energy = energy;
  }
  return attrs;
}
function allowedLanguage(data: Map<string,string>): boolean {
  const languages = ["language", "card language"].flatMap(key => data.has(key) ? [data.get(key)!] : []);
  return languages.every(v => ["en","eng","english"].includes(v.toLowerCase()));
}
function candidateProduct(game: TcgcsvGame, product: RawProduct, group: TcgcsvGroup): Omit<TcgcsvRow, "finish"|"market_price_cents"> | null {
  const name = cleanFact(product.name);
  const data = facts(product);
  if (!name || !data || !allowedLanguage(data) || foreignLanguage.test(name) || foreignLanguage.test(group.name) || foreignGroup.test(group.name) || /\bnon[- ]english\b/i.test(name) || nonSingle.test(name))
    return null;
  const number = collectorNumber(data);
  const attrs = factualAttributes(game, data);
  // Number and explicit rarity are conservative minimum evidence of a physical
  // single. Code cards and sealed/accessory fields are excluded even with both.
  if (!number || !attrs.rarity || nonSingleType.test(String(attrs.rarity)) ||
    (attrs.type !== undefined && nonSingleType.test(String(attrs.type)))) return null;
  return {
    product_id: String(product.productId), group_id: group.id, name,
    set_name: group.name, collector_number: number, attributes: attrs,
  };
}
function addToMap<T>(map: Map<number,T[]>, key: number, value: T) {
  const values = map.get(key);
  if (values) values.push(value);
  else map.set(key, [value]);
}

export function normalizeTcgcsvGroup(rawGame: TcgcsvGame, rawGroup: TcgcsvGroup, rawProducts: unknown, rawPrices: unknown): TcgcsvGroupResult {
  const game = TcgcsvGameSchema.parse(rawGame);
  const group = internalGroup.parse(rawGroup);
  const products = providerParse(z.array(ProductSchema).max(50_000), rawProducts);
  const prices = providerParse(z.array(PriceSchema).max(50_000), rawPrices);
  if (products.some(row => row.categoryId !== TCGCSV_CATEGORY_IDS[game] || row.groupId !== Number(group.id)))
    throw new Error("TCGCSV_GROUP_MISMATCH");
  const productById = new Map<number, RawProduct[]>();
  const priceByProduct = new Map<number, RawPrice[]>();
  for (const product of products) addToMap(productById, product.productId, product);
  for (const price of prices) addToMap(priceByProduct, price.productId, price);
  const rows: TcgcsvRow[] = [];
  let skipped = 0;
  // Counts excluded products (or duplicate product rows), unsupported/ambiguous
  // variant quotes and orphan price rows. No guessed rows are emitted.
  for (const [productId, productRows] of productById) {
    if (productRows.length !== 1) { skipped += productRows.length; continue; }
    const product = productRows[0]!;
    const card = candidateProduct(game, product, group);
    if (!card) { skipped++; continue; }
    const priceRows = priceByProduct.get(productId) ?? [];
    // A product ID does not identify a finish. No price rows means no verified
    // finish data, so do not synthesize a Normal variant.
    if (priceRows.length === 0) { skipped++; continue; }
    const byFinish = new Map<TcgcsvFinish, RawPrice[]>();
    for (const price of priceRows) {
      const finish = normalizeTcgcsvFinish(price.subTypeName);
      if (!finish) { skipped++; continue; }
      const existing = byFinish.get(finish);
      if (existing) existing.push(price);
      else byFinish.set(finish, [price]);
    }
    for (const [finish, quotes] of byFinish) {
      if (quotes.length !== 1) { skipped += quotes.length; continue; }
      const marketPrice = product.presaleInfo?.isPresale ? null : tcgcsvCents(quotes[0]!.marketPrice);
      rows.push(TcgcsvRowSchema.parse({...card, finish, market_price_cents: marketPrice}));
    }
  }
  for (const [productId, priceRows] of priceByProduct) {
    if (!productById.has(productId)) skipped += priceRows.length;
  }
  rows.sort((a,b) => Number(a.product_id) - Number(b.product_id) || (a.finish < b.finish ? -1 : a.finish > b.finish ? 1 : 0));
  return {rows, skipped};
}

const BASE = "https://tcgcsv.com";
const USER_AGENT = "Cardalog/0.1 (private collection synchronization; https://github.com/wong-johnathan/cardalog)";
const MIN_SPACING_MS = 110;
const REQUEST_TIMEOUT_MS = 20_000;
const MAX_JSON_BYTES = 32 * 1024 * 1024;
const MAX_TEXT_BYTES = 256;
const MAX_UTC_DAY_REQUESTS = 9000; // Conservative share of documented 10,000/day; one queued client per worker.
// Bounded response body including decompressed bytes. Never retain or log
// provider raw error bodies.
async function readText(response: Response, limit: number): Promise<string> {
  const announced = response.headers.get("content-length");
  if (announced !== null && /^\d+$/.test(announced) && Number(announced) > limit) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error("TCGCSV_RESPONSE_LIMIT");
  }
  if (!response.body) throw new Error("TCGCSV_EMPTY_RESPONSE");
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", {fatal:true});
  let bytes = 0;
  let text = "";
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > limit) throw new Error("TCGCSV_RESPONSE_LIMIT");
      text += decoder.decode(chunk.value,{stream:true});
    }
    return text + decoder.decode();
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    if (error instanceof Error && error.message === "TCGCSV_RESPONSE_LIMIT") throw error;
    throw new Error("TCGCSV_RESPONSE_READ");
  } finally {
    reader.releaseLock();
  }
}

export class TcgcsvClient {
  private queue: Promise<unknown> = Promise.resolve();
  private lastStarted = -MIN_SPACING_MS;
  private budgetDay = "";
  private requestsToday = 0;
  constructor(private readonly transport: typeof fetch = globalThis.fetch) {}

  private request(path: string, mode: "json" | "text"): Promise<unknown> {
    const task = this.queue.then(async () => {
      const elapsed = performance.now() - this.lastStarted;
      if (elapsed < MIN_SPACING_MS) await delay(MIN_SPACING_MS - elapsed);
      const day = new Date().toISOString().slice(0,10);
      if (this.budgetDay !== day) { this.budgetDay = day; this.requestsToday = 0; }
      if (this.requestsToday >= MAX_UTC_DAY_REQUESTS) throw new Error("TCGCSV_DAILY_LIMIT");
      this.requestsToday += 1;
      this.lastStarted = performance.now();
      const expected = BASE + path;
      let response: Response;
      try {
        response = await this.transport(expected, {
          method:"GET", redirect:"error", signal:AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          headers:{"User-Agent":USER_AGENT, Accept:mode === "json" ? "application/json" : "text/plain"},
          credentials:"omit",
        });
      } catch {
        throw new Error("TCGCSV_TRANSPORT");
      }
      if (!response.ok || (response.url !== "" && response.url !== expected)) {
        await response.body?.cancel().catch(() => undefined);
        throw new Error(response.status === 429 ? "TCGCSV_RATE_LIMIT" : "TCGCSV_HTTP");
      }
      const text = await readText(response,mode === "json" ? MAX_JSON_BYTES : MAX_TEXT_BYTES);
      if (mode === "text") return text;
      try { return JSON.parse(text) as unknown; }
      catch { throw new Error("TCGCSV_JSON"); }
    });
    this.queue = task.catch(() => undefined);
    return task;
  }

  async lastUpdated(): Promise<string> {
    const value = await this.request("/last-updated.txt","text");
    if (typeof value !== "string") throw new Error("TCGCSV_TIMESTAMP");
    return parseTcgcsvTimestamp(value);
  }

  async groups(rawGame: TcgcsvGame): Promise<TcgcsvGroup[]> {
    const game = TcgcsvGameSchema.parse(rawGame);
    const categoryId = TCGCSV_CATEGORY_IDS[game];
    const result = providerParse(envelope(GroupSchema),await this.request(`/tcgplayer/${categoryId}/groups`,"json"));
    const seen = new Set<number>();
    for (const group of result.results) {
      if (group.categoryId !== categoryId || seen.has(group.groupId)) throw new Error("TCGCSV_GROUP_MISMATCH");
      seen.add(group.groupId);
    }
    return result.results.map(group => ({id:String(group.groupId),name:group.name})).sort((a,b) => Number(a.id)-Number(b.id));
  }

  async fetchGroup(rawGame: TcgcsvGame, rawGroup: TcgcsvGroup): Promise<TcgcsvGroupResult> {
    const game = TcgcsvGameSchema.parse(rawGame);
    const group = internalGroup.parse(rawGroup);
    const categoryId = TCGCSV_CATEGORY_IDS[game];
    // Fixed-origin and bounded numeric category and group path only. No
    // provider URLs, redirects, images or embedded links are followed.
    const products = providerParse(envelope(ProductSchema),await this.request(`/tcgplayer/${categoryId}/${group.id}/products`,"json"));
    const prices = providerParse(envelope(PriceSchema),await this.request(`/tcgplayer/${categoryId}/${group.id}/prices`,"json"));
    return normalizeTcgcsvGroup(game,group,products.results,prices.results);
  }
}
