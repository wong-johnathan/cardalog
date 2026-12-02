import type { MetadataRoute } from "next";
import { fixtureCatalogueEnabled } from "../src/worker/demo";
import { loadAllBrowse, SITE_URL } from "../src/components/catalogue/load";

// Dynamic so the sitemap reflects the runtime catalogue rather than a
// build-time snapshot. Only eligible public canonical URLs are listed.
export const dynamic = "force-dynamic";

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const entries: MetadataRoute.Sitemap = [
    { url: `${SITE_URL}/`, changeFrequency: "weekly", priority: 0.6 },
    { url: `${SITE_URL}/catalogue`, changeFrequency: "daily", priority: 0.9 },
    { url: `${SITE_URL}/sets`, changeFrequency: "weekly", priority: 0.7 },
    { url: `${SITE_URL}/prices/movers`, changeFrequency: "daily", priority: 0.7 },
  ];
  // Never enumerate the live privately licensed catalogue into SEO output.
  if (!fixtureCatalogueEnabled(process.env)) return entries;
  const result = await loadAllBrowse({ game: "ALL" });
  if (result.ok) {
    const setIds = new Set<string>();
    for (const card of result.data.rows) {
      entries.push({ url: `${SITE_URL}/cards/${encodeURIComponent(card.id)}`, changeFrequency: "weekly", priority: 0.5 });
      setIds.add(`${card.game}:${card.set_code}`);
    }
    for (const identity of setIds) {
      entries.push({ url: `${SITE_URL}/sets/${encodeURIComponent(identity)}`, changeFrequency: "weekly", priority: 0.5 });
    }
  }
  return entries;
}
