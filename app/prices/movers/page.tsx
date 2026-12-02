import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { CatalogueTabs } from "../../../src/components/catalogue/CatalogueTabs";
import { loadMovers, loadMoversWindow, SITE_URL, UNAVAILABLE_NOTICE } from "../../../src/components/catalogue/load";
import { catalogueModeLabel } from "../../../src/components/catalogue/money";
import { MoversTable } from "../../../src/components/insights/MoversTable";
import { GAME_LABELS } from "../../../src/games";
import { gameScopeFromQuery } from "../../../src/components/shell/game-navigation";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Price movers",
  description: "USD reference price movers across the Cardalog catalogue.",
  alternates: { canonical: `${SITE_URL}/prices/movers` },
  robots: { index: false, follow: false },
};

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

function first(value: string | string[] | undefined): string | undefined {
  return typeof value === "string" ? value : Array.isArray(value) ? value[0] : undefined;
}

export default async function MoversPage({ searchParams }: Props) {
  const query = await searchParams;
  const game = gameScopeFromQuery(query.game);
  if (!game) notFound();
  const suppliedFrom = first(query.from), suppliedTo = first(query.to);
  const window = (!suppliedFrom || !suppliedTo) ? await loadMoversWindow(game) : null;
  const from = suppliedFrom ?? (window?.ok ? window.data.from : "2026-01-01T00:00:00Z");
  const to = suppliedTo ?? (window?.ok ? window.data.to : "2026-01-07T00:00:00Z");
  const movers = await loadMovers(from, to, game);

  return (
    <>
      {game !== "ALL" && <p className="eyebrow">{GAME_LABELS[game]}</p>}
      <h1>Price movers</h1>
      <CatalogueTabs active="movers" game={game} />
      <form method="get" action="/prices/movers" className="panel" style={{ margin: "16px 0" }}>
        {game !== "ALL" && <input type="hidden" name="game" value={game} />}
        <div className="field">
          <label htmlFor="from">From (UTC instant; live uses its calendar day)</label>
          <input id="from" name="from" defaultValue={from} />
        </div>
        <div className="field">
          <label htmlFor="to">To (UTC instant; live uses its calendar day)</label>
          <input id="to" name="to" defaultValue={to} />
        </div>
        <button type="submit" className="button primary">Update window</button>
      </form>
      {movers.ok ? (
        <>
          <MoversTable rows={movers.data.rows} excluded={movers.data.excluded} byId={movers.data.byId} from={movers.data.from} to={movers.data.to} rounding={movers.data.rounding}
            {...("comparison" in movers.data ? { comparison: movers.data.comparison, totalRanked: movers.data.total_ranked, totalExcluded: movers.data.total_excluded } : {})} />
          <p className="support">{catalogueModeLabel(movers.data.mode)} · {movers.data.notice}</p>
        </>
      ) : (
        <p className="notice" role="status">{UNAVAILABLE_NOTICE}</p>
      )}
    </>
  );
}
