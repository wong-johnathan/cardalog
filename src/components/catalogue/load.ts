import "server-only";
import { getCatalogueReader } from "../../server/catalogue/runtime";
import type { CatalogueGameScope } from "../../server/catalogue/query";

// Server-side read seam for the public SSR pages. The pages consume the
// delivered B7 read models only; they never query tables directly or invent
// endpoints. NOT_FOUND distinguishes a known-missing identity (404) from a
// genuinely unavailable read model (honest unavailable state).

export const SITE_URL = process.env.SITE_URL ?? "http://localhost:3000";
export const UNAVAILABLE_NOTICE =
  "Catalogue data is unavailable in this deployment. Production source use and mapping are not cleared.";

export type Load<T> = { ok: true; data: T } | { ok: false; code: "NOT_FOUND" | "UNAVAILABLE" };

type Reader = ReturnType<typeof getCatalogueReader>;
type BrowseData = Awaited<ReturnType<Reader["browse"]>>;

async function run<T>(read: (reader: Reader) => Promise<T>): Promise<Load<T>> {
  try {
    return { ok: true, data: await read(getCatalogueReader()) };
  } catch (error) {
    if (error instanceof Error && error.message === "NOT_FOUND") return { ok: false, code: "NOT_FOUND" };
    return { ok: false, code: "UNAVAILABLE" };
  }
}

export function loadBrowse(input: Record<string, string | string[] | undefined>) {
  return run((reader) => reader.browse(input));
}
export async function loadAllBrowse(input: Record<string, string | string[] | undefined>): Promise<Load<BrowseData>> {
  const pageSize = 100;
  const first = await loadBrowse({ ...input, page: "1", page_size: String(pageSize) });
  if (!first.ok) return first;
  const rows = [...first.data.rows];
  const pages = Math.ceil(first.data.total / pageSize);
  for (let page = 2; page <= pages; page += 1) {
    const next = await loadBrowse({ ...input, page: String(page), page_size: String(pageSize) });
    if (!next.ok) return next;
    rows.push(...next.data.rows);
  }
  return { ok: true, data: { ...first.data, rows } };
}
export function loadDetail(id: string) {
  return run((reader) => reader.detail(id));
}
export function loadHistory(id: string, from: string, to: string) {
  return run((reader) => reader.history(id, from, to));
}
export function loadSet(identity: string, options: { mode: "PRINTINGS" | "ALL_FINISHES"; include_promos: boolean }) {
  return run((reader) => reader.set(identity, options));
}
export function loadMovers(from: string, to: string, game: CatalogueGameScope = "ALL") {
  return run((reader) => reader.movers(from, to, game));
}
export function loadMoversWindow(game: CatalogueGameScope = "ALL") {
  return run((reader) => reader.moversWindow(game));
}
export function loadSets(game: CatalogueGameScope = "ALL") {
  return run((reader) => reader.sets(game));
}
