"use client";

import { useEffect, useSyncExternalStore } from "react";
import { ACTIVE_GAME_CODES, GAME_LABELS, isGameCode, type GameCode } from "../../games";
import { currentGameSection, GAME_CONTEXT_EVENT, gameScopeFromLocation, gameSectionHref, gameWorkspaceHref, type GameScope } from "./game-navigation";

function subscribe(onChange: () => void) {
  window.addEventListener("popstate", onChange);
  window.addEventListener(GAME_CONTEXT_EVENT, onChange);
  return () => {
    window.removeEventListener("popstate", onChange);
    window.removeEventListener(GAME_CONTEXT_EVENT, onChange);
  };
}

function getScope(): GameScope {
  // A card's server-resolved variant identity is authoritative on its detail
  // page, where there is intentionally no game query string in the canonical URL.
  if (window.location.pathname.startsWith("/cards/")) {
    const hint = document.querySelector<HTMLElement>("[data-cardalog-game-hint]");
    if (hint?.dataset.cardalogPath === window.location.pathname && isGameCode(hint.dataset.cardalogGameHint)) {
      return hint.dataset.cardalogGameHint;
    }
  }
  return gameScopeFromLocation(window.location.pathname, window.location.search);
}

const serverScope = (): GameScope => "ALL";

// Read the actual URL instead of a saved preference: browser Back, Forward,
// explicit game choice, and catalogue query updates all retain their own view.
export function useGameScope(): GameScope {
  return useSyncExternalStore(subscribe, getScope, serverScope);
}

export function GameScopeHint({ game, path }: { game: GameCode; path: string }) {
  useEffect(() => {
    window.dispatchEvent(new Event(GAME_CONTEXT_EVENT));
  }, [game, path]);
  return <span hidden data-cardalog-game-hint={game} data-cardalog-path={path} />;
}

export function GameWorkspaceNav({ pathname, game }: { pathname: string; game: GameScope }) {
  const section = currentGameSection(pathname);
  return (
    <nav className="game-workspace-nav" aria-label="Game workspaces">
      <span className="support">Workspace</span>
      <a href={section ? gameSectionHref(section, "ALL") : "/"} aria-current={game === "ALL" ? "page" : undefined}>All games</a>
      {ACTIVE_GAME_CODES.map((code) => (
        <a key={code} href={section ? gameSectionHref(section, code) : gameWorkspaceHref(code)} aria-current={game === code ? "page" : undefined}>
          {GAME_LABELS[code]}
        </a>
      ))}
    </nav>
  );
}
