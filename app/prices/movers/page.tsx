import type { Metadata } from "next";
import { CatalogueTabs } from "../../../src/components/catalogue/CatalogueTabs";
import { loadAllBrowse, loadMovers, SITE_URL, UNAVAILABLE_NOTICE } from "../../../src/components/catalogue/load";
import { MoversTable } from "../../../src/components/insights/MoversTable";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Price movers",
  description: "USD reference price movers across the Cardalog catalogue.",
  alternates: { canonical: `${SITE_URL}/prices/movers` },
  robots: { index: true, follow: true },
};

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

function first(value: string | string[] | undefined): string | undefined {
  return typeof value === "string" ? value : Array.isArray(value) ? value[0] : undefined;
}

export default async function MoversPage({ searchParams }: Props) {
  const query = await searchParams;
  const from = first(query.from) ?? "2026-01-01T00:00:00Z";
  const to = first(query.to) ?? "2026-01-07T00:00:00Z";
  const [movers, browse] = await Promise.all([
    loadMovers(from, to),
    loadAllBrowse({ game: "ALL" }),
  ]);

  const byId: Record<string, { name: string; game: string }> = {};
  if (browse.ok) {
    for (const card of browse.data.rows) byId[card.id] = { name: card.name, game: card.game };
  }

  return (
    <>
      <h1>Price movers</h1>
      <CatalogueTabs active="movers" />
      <form method="get" action="/prices/movers" className="panel" style={{ margin: "16px 0" }}>
        <div className="field">
          <label htmlFor="from">From (UTC instant)</label>
          <input id="from" name="from" defaultValue={from} />
        </div>
        <div className="field">
          <label htmlFor="to">To (UTC instant)</label>
          <input id="to" name="to" defaultValue={to} />
        </div>
        <button type="submit" className="button primary">Update window</button>
      </form>
      {movers.ok ? (
        <>
          <MoversTable rows={movers.data.rows} excluded={movers.data.excluded} byId={byId} from={movers.data.from} to={movers.data.to} rounding={movers.data.rounding} />
          <p className="support">{movers.data.mode === "fixture" ? `Synthetic fixture data · ${movers.data.notice}` : `Catalogue unavailable · ${movers.data.notice}`}</p>
        </>
      ) : (
        <p className="notice" role="status">{UNAVAILABLE_NOTICE}</p>
      )}
    </>
  );
}
