import type { ArtworkIdentity } from "./cache";

export type ExtraProvider = "lorcanajson" | "tcgdex" | "riftbound";
export type ExtraTarget = { provider: ExtraProvider; locator: string; metadataUrl: string; metadataLimit: number; contentType: "image/jpeg" | "image/png" };
export const extraProviderSettings = {
  lorcanajson: { game: "LORCANA", env: "LORCANAJSON", locator: /^[A-Z0-9]{1,12}$/, finishes: ["NORMAL", "FOIL"] },
  tcgdex: { game: "POKEMON", env: "TCGDEX", locator: /^[a-zA-Z0-9_]+-[a-zA-Z0-9_]+(?:-[a-zA-Z0-9_]+)*$/, finishes: ["NORMAL", "HOLOFOIL", "REVERSE_HOLOFOIL"] },
  riftbound: { game: "RIFTBOUND", env: "RIFTBOUND", locator: /^[a-z0-9*]+(?:-[a-z0-9*]+)+$/, finishes: ["NORMAL", "FOIL"] },
} as const;
export function extraTarget(provider: ExtraProvider, locator: string): ExtraTarget | null {
  if (provider === "lorcanajson") return {provider, locator, metadataUrl: `https://lorcanajson.org/files/current/en/sets/setdata.${locator}.json`, metadataLimit: 4 * 1024 * 1024, contentType: "image/jpeg"};
  if (provider === "tcgdex") return {provider, locator, metadataUrl: `https://api.tcgdex.net/v2/en/cards/${locator}`, metadataLimit: 128 * 1024, contentType: "image/jpeg"};
  if (provider === "riftbound") return {provider, locator, metadataUrl: "https://raw.githubusercontent.com/Dystorted888/riftbound-card-data/main/data/cards.json", metadataLimit: 4 * 1024 * 1024, contentType: "image/png"};
  return null;
}
function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function allowedUrl(value: unknown, origin: string, path: RegExp): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    return url.origin === origin && !url.username && !url.password && !url.hash && !url.search && path.test(url.pathname) ? url.href : null;
  } catch { return null; }
}
function sameName(a: unknown, b: unknown) {
  return typeof a === "string" && typeof b === "string" && a.normalize("NFC").trim().toLowerCase() === b.normalize("NFC").trim().toLowerCase();
}
// Preserve suffixes and totals; ignore only leading zeroes in numeric parts.
function normalizedNumber(value: string) { return value.replace(/(^|\/)(0+)(?=\d)/g, "$1"); }
function sameNumber(actual: string, full: string) {
  const a = normalizedNumber(actual), f = normalizedNumber(full);
  return a === f || (!a.includes("/") && a === f.split("/")[0]);
}
export function matchExtra(identity: ArtworkIdentity, target: ExtraTarget, data: unknown): string | null {
  const row = record(data);
  const productId = Number(identity.source_id.split(":")[0]);
  if (target.provider === "lorcanajson") {
    if (row.code !== target.locator || !Array.isArray(row.cards) || row.cards.length > 2000) return null;
    const matches = row.cards.map(record).filter(card => record(card.externalLinks).tcgPlayerId === productId);
    if (matches.length !== 1) return null;
    const card = matches[0]!;
    const identifier = typeof card.fullIdentifier === "string" ? /^(\d+\/\d+) • EN • ([A-Z0-9]+)$/.exec(card.fullIdentifier) : null;
    if (!identifier?.[1] || identifier[2] !== target.locator || !sameNumber(identity.collector_number, identifier[1]) || !sameName(identity.name, card.fullName) || !Array.isArray(card.foilTypes)) return null;
    const images = record(card.images);
    const foil = identity.finish === "FOIL";
    if (foil ? !card.foilTypes.includes("Silver") : !card.foilTypes.includes("None")) return null;
    return allowedUrl(foil && images.fullFoil !== undefined ? images.fullFoil : images.thumbnail, "https://api.lorcana.ravensburger.com", /^\/images\/en\/set[A-Z0-9]+\/[a-zA-Z0-9_-]+\.jpg$/);
  }
  if (target.provider === "tcgdex") {
    const set = record(row.set), count = record(set.cardCount).official;
    const local = row.localId;
    if (row.id !== target.locator || typeof local !== "string" || !/^[a-zA-Z0-9_-]+$/.test(local) || typeof set.id !== "string" || !/^[a-zA-Z0-9_-]+$/.test(set.id) || `${set.id}-${local}` !== row.id || !sameName(identity.name, row.name) || !Number.isSafeInteger(count) || !sameNumber(identity.collector_number, `${local}/${count}`) || !Array.isArray(row.variants_detailed)) return null;
    const finish = {NORMAL:"normal", HOLOFOIL:"holo", REVERSE_HOLOFOIL:"reverse"}[identity.finish];
    const matches = row.variants_detailed.map(record).filter(v => v.type === finish && record(v.thirdParty).tcgplayer === productId);
    const variant = matches[0];
    if (matches.length !== 1 || !variant || variant.size !== "standard" || variant.stamp !== undefined || variant.subtype !== undefined) return null;
    const image = allowedUrl(row.image, "https://assets.tcgdex.net", /^\/en\/[a-zA-Z0-9_-]+\/[a-zA-Z0-9_-]+\/[a-zA-Z0-9_-]+$/);
    return image?.endsWith(`/${set.id}/${local}`) ? `${image}/low.jpg` : null;
  }
  if (target.provider === "riftbound") {
    if (row.schema_version !== 1 || row.locale !== "en_US" || !Array.isArray(row.cards) || row.cards.length > 5000) return null;
    const cards = row.cards.map(record);
    const matches = cards.filter(c => c.id === target.locator);
    if (matches.length !== 1) return null;
    const card = matches[0]!, set = record(card.set);
    if (!sameName(identity.attributes?.set_name, set.name) || !sameName(identity.name, card.display_name) || typeof card.public_code !== "string" || typeof set.id !== "string" || !card.public_code.startsWith(`${set.id}-`)) return null;
    const code = card.public_code.slice(set.id.length + 1);
    const collector = identity.collector_number.startsWith(`${set.id}-`) ? identity.collector_number.slice(set.id.length + 1) : identity.collector_number;
    if (!collector.includes("/") || normalizedNumber(collector) !== normalizedNumber(code) || cards.filter(c => c.public_code === card.public_code).length !== 1) return null;
    const image = record(card.image).url;
    if (typeof image !== "string") return null;
    try {
      const url = new URL(image);
      return url.origin === "https://cmsassets.rgpub.io" && !url.username && !url.password && !url.hash && url.search === "?accountingTag=RB" && /^\/sanity\/images\/dsfx7636\/game_data_live\/[a-f0-9]{40}-\d+x\d+\.png$/.test(url.pathname) ? url.href : null;
    } catch { return null; }
  }
  return null;
}
