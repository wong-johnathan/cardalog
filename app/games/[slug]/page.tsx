import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { activeGameFromSlug, GAME_REGISTRY } from "../../../src/games";
import { gameSectionHref, type GameSection } from "../../../src/components/shell/game-navigation";

type Props = { params: Promise<{ slug: string }> };
const sections: readonly { path: GameSection; label: string; description: string }[] = [
  { path: "/catalogue", label: "Catalogue", description: "Browse cards, printings and finishes with game-specific filters." },
  { path: "/sets", label: "Sets", description: "Explore releases and track set completion." },
  { path: "/prices/movers", label: "Price movers", description: "Compare available reference prices and their changes." },
  { path: "/marketplace", label: "Marketplace", description: "Browse available listings for this game." },
  { path: "/collection", label: "My collection", description: "Manage owned variants, inventory lots and valuation." },
];

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const game = activeGameFromSlug((await params).slug);
  return { title: game ? GAME_REGISTRY[game].label : "Game workspace" };
}

export default async function GameWorkspacePage({ params }: Props) {
  const game = activeGameFromSlug((await params).slug);
  if (!game) notFound();
  const { label } = GAME_REGISTRY[game];
  return (
    <>
      <section className="page-intro">
        <p className="eyebrow">Game workspace</p>
        <h1>{label}</h1>
        <p>Browse and manage {label} cards in their own workspace. Your account is shared, while catalogue and collection views remain game-specific.</p>
      </section>
      <ul className="game-workspace-grid">
        {sections.map((section) => (
          <li key={section.path}>
            <a className="workspace-card" href={gameSectionHref(section.path, game)}>
              <span className="workspace-card-label">{section.label}</span>
              <span className="support">{section.description}</span>
            </a>
          </li>
        ))}
      </ul>
      <p className="support">Catalogue and reference coverage depend on configured, approved data sources. Cardalog does not treat missing data as zero.</p>
      <div className="actions">
        <Link className="button" href="/" prefetch={false}>Switch game workspace</Link>
        <a className="button" href="/collection">All-games collection</a>
        <Link className="button" href="/data" prefetch={false}>Data management</Link>
      </div>
    </>
  );
}
