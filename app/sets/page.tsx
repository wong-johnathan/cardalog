import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { CatalogueTabs } from "../../src/components/catalogue/CatalogueTabs";
import { loadSets, SITE_URL, UNAVAILABLE_NOTICE } from "../../src/components/catalogue/load";
import { GAME_LABELS } from "../../src/components/catalogue/money";
import { gameScopeFromQuery } from "../../src/components/shell/game-navigation";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Sets",
  description: "Browse card sets across Magic: The Gathering, Pokémon, Riftbound and Lorcana.",
  alternates: { canonical: `${SITE_URL}/sets` },
  robots: { index: true, follow: true },
};

export default async function SetsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const game = gameScopeFromQuery((await searchParams).game);
  if (!game) notFound();
  const result = await loadSets(game);
  return (
    <>
      {game !== "ALL" && <p className="eyebrow">{GAME_LABELS[game]}</p>}
      <h1>Sets</h1>
      <CatalogueTabs active="sets" game={game} />
      {result.ok ? (
        <>
          <SetList rows={result.data.rows} />
          <p className="support">{result.data.mode === "fixture" ? `Synthetic fixture data · ${result.data.notice}` : `Catalogue unavailable · ${result.data.notice}`}</p>
        </>
      ) : (
        <p className="notice" role="status">{UNAVAILABLE_NOTICE}</p>
      )}
    </>
  );
}

function SetList({ rows }: { rows: readonly { game: string; set_code: string; count: number }[] }) {
  if (rows.length === 0) return <p className="support" role="status">No sets are available.</p>;
  return (
    <ul className="panel" style={{ listStyle: "none", margin: 0, padding: 0 }}>
      {rows.map((set) => (
        <li key={`${set.game}:${set.set_code}`} style={{ padding: "12px 0", borderBottom: "1px solid var(--separator)" }}>
          <Link href={`/sets/${encodeURIComponent(`${set.game}:${set.set_code}`)}`}>
            {GAME_LABELS[set.game] ?? set.game} · {set.set_code}
          </Link>
          <span className="support"> ({set.count} {set.count === 1 ? "variant" : "variants"})</span>
        </li>
      ))}
    </ul>
  );
}
