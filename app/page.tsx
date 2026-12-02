import { ACTIVE_GAME_CODES, GAME_REGISTRY } from "../src/games";
import { gameWorkspaceHref } from "../src/components/shell/game-navigation";

export default function Home() {
  return (
    <section className="panel hero">
      <p className="eyebrow">Your cards, together</p>
      <h1>A home for every game you collect.</h1>
      <p>Explore cards and manage your collection across four games, with a single Cardalog account. Each game has its own catalogue, sets, price movers and collection views.</p>
      <ul className="game-workspace-grid">
        {ACTIVE_GAME_CODES.map((game) => (
          <li key={game}>
            <a className="workspace-card" href={gameWorkspaceHref(game)}>
              <span className="workspace-card-label">{GAME_REGISTRY[game].label}</span>
              <span className="support">Open game workspace</span>
            </a>
          </li>
        ))}
      </ul>
      <div className="actions">
        <a href="/catalogue" className="button primary">Explore all games</a>
        <a href="/sign-in" className="button">Sign in</a>
        <a href="/data" className="button">Data management</a>
      </div>
      <p className="support" style={{ marginTop: 24 }}>Live card data and prices depend on available, approved providers. Any synthetic catalogue content is labelled; unavailable quotes are never invented.</p>
    </section>
  );
}
