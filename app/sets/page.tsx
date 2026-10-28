import type { Metadata } from "next";
import Link from "next/link";
import { CatalogueTabs } from "../../src/components/catalogue/CatalogueTabs";
import { loadAllBrowse, SITE_URL, UNAVAILABLE_NOTICE } from "../../src/components/catalogue/load";
import { GAME_LABELS } from "../../src/components/catalogue/money";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Sets",
  description: "Browse card sets across Magic: The Gathering, Pokemon, Grand Archive, Riftbound and Lorcana.",
  alternates: { canonical: `${SITE_URL}/sets` },
  robots: { index: true, follow: true },
};

export default async function SetsPage() {
  const result = await loadAllBrowse({ game: "ALL" });
  return (
    <>
      <h1>Sets</h1>
      <CatalogueTabs active="sets" />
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

function SetList({ rows }: { rows: readonly { game: string; set_code: string; name: string }[] }) {
  const bySet = new Map<string, { game: string; set_code: string; count: number }>();
  for (const row of rows) {
    const key = `${row.game}:${row.set_code}`;
    const existing = bySet.get(key);
    if (existing) existing.count += 1;
    else bySet.set(key, { game: row.game, set_code: row.set_code, count: 1 });
  }
  const sets = [...bySet.values()].sort((a, b) => a.game.localeCompare(b.game) || a.set_code.localeCompare(b.set_code));
  if (sets.length === 0) return <p className="support" role="status">No sets are available.</p>;
  return (
    <ul className="panel" style={{ listStyle: "none", margin: 0, padding: 0 }}>
      {sets.map((set) => (
        <li key={`${set.game}:${set.set_code}`} style={{ padding: "12px 0", borderBottom: "1px solid var(--separator)" }}>
          <Link href={`/sets/${encodeURIComponent(`${set.game}:${set.set_code}`)}`}>
            {GAME_LABELS[set.game] ?? set.game} · {set.set_code}
          </Link>
          <span className="support"> ({set.count} {set.count === 1 ? "card" : "cards"})</span>
        </li>
      ))}
    </ul>
  );
}
