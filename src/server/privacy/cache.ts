import "server-only";

// Cache-isolation policy (ADR-004, AC-020/059/060): anything that touches a
// session or owner-private data is `Cache-Control: private, no-store`. Public
// read pages may use bounded revalidation keyed ONLY by public inputs; shared
// profile/inventory read models are separate authorized surfaces that never
// carry owner finance.

export const PRIVATE_NO_STORE = Object.freeze({ "Cache-Control": "private, no-store" });

export function privateNoStoreHeaders(): Readonly<Record<string, string>> {
  return PRIVATE_NO_STORE;
}

export function publicCacheControl(maxAgeSeconds: number, revalidateSeconds = 0): Readonly<Record<string, string>> {
  const age = Math.max(0, Math.floor(maxAgeSeconds));
  const revalidate = Math.max(0, Math.floor(revalidateSeconds));
  const directives =
    revalidate > 0
      ? `public, max-age=${age}, stale-while-revalidate=${revalidate}`
      : `public, max-age=${age}`;
  return { "Cache-Control": directives };
}

// Merge private no-store over any base headers so a shared response path can
// never leak a session into a public cache.
export function withNoStore(base: Readonly<Record<string, string>> = {}): Record<string, string> {
  return { ...base, ...PRIVATE_NO_STORE };
}
