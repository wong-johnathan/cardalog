import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { gameScopeFromQuery } from "../../src/components/shell/game-navigation";
import { CatalogueTabs } from "../../src/components/catalogue/CatalogueTabs";
import { CatalogueBrowser } from "../../src/components/catalogue/CatalogueBrowser";
import { loadBrowse, SITE_URL, UNAVAILABLE_NOTICE } from "../../src/components/catalogue/load";
import { queryFromRecord, toApiParams, viewFromNormalized } from "../../src/components/catalogue/query";
import { fixtureCatalogueEnabled } from "../../src/worker/demo";
import { serializeJsonLd } from "../../src/components/catalogue/seo";

export const dynamic = "force-dynamic";

const description = "Browse trading cards across Magic: The Gathering, Pokémon, Riftbound and Lorcana.";

// Every query view points at the single canonical catalogue. Filter/search/page
// permutations remain useful, reloadable views, but must not become duplicate
// indexable pages.
export async function generateMetadata({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<Metadata> {
  const query = await searchParams;
  const filtered = Object.values(query).some((value) => value !== undefined);
  return {
    title: "Catalogue",
    description,
    alternates: { canonical: `${SITE_URL}/catalogue` },
    robots: fixtureCatalogueEnabled(process.env) ? (filtered ? { index: false, follow: true } : { index: true, follow: true }) : { index: false, follow: false },
  };
}

export default async function CataloguePage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const params = await searchParams;
  const game = gameScopeFromQuery(params.game);
  if (!game) notFound();
  const requested = queryFromRecord(params);
  const result = await loadBrowse(Object.fromEntries(toApiParams(requested)));

  return (
    <>
      <h1>Catalogue</h1>
      {result.ok ? (
        <>
          <CatalogueBrowser
            initialQuery={viewFromNormalized(result.data.query)}
            initialRows={result.data.rows}
            initialTotal={result.data.total}
            initialMode={result.data.mode}
            initialNotice={result.data.notice}
            showTabs
          />
          {result.data.mode === "fixture" && <script
            type="application/ld+json"
            dangerouslySetInnerHTML={{
              __html: serializeJsonLd({
                "@context": "https://schema.org",
                "@type": "ItemList",
                name: "Cardalog catalogue",
                numberOfItems: result.data.rows.length,
                itemListElement: result.data.rows.map((card, index) => ({
                  "@type": "ListItem",
                  position: index + 1,
                  name: card.name,
                  url: `${SITE_URL}/cards/${encodeURIComponent(card.id)}`,
                })),
              }),
            }}
          />}
        </>
      ) : (
        <>
          <CatalogueTabs active="cards" game={game} />
          <p className="notice" role="status">{UNAVAILABLE_NOTICE}</p>
        </>
      )}
    </>
  );
}
