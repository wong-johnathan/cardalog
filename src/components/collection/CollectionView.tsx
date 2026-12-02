"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import type { InventoryValuation } from "../../contracts/inventory";
import type { Game } from "../../contracts/common";
import { ACTIVE_GAME_CODES, GAME_LABELS } from "../../games";
import { apiGet, ApiError } from "./http";
import { ValuationSummary } from "./ValuationSummary";
import { LotPanel } from "./LotPanel";
import styles from "./financial.module.css";

type LoadState =
  | { phase: "loading" }
  | { phase: "ready"; valuation: InventoryValuation }
  | { phase: "error"; code: string };

// Owner collection view. Server-side authorization is enforced by the page's
// AccessBoundary; this component only renders the owner-private read model that
// the delivered endpoints actually return. It never calls guarded writes
// directly and never selects another owner.
export function CollectionView({ variantId, game }: { variantId?: string; game?: Game }) {
  const [state, setState] = useState<LoadState>({ phase: "loading" });

  const load = useCallback(async (showLoading = true) => {
    if (showLoading) setState({ phase: "loading" });
    try {
      const valuation = await apiGet<InventoryValuation>(game ? `/api/collection/valuation?game=${game}` : "/api/collection/valuation");
      setState({ phase: "ready", valuation });
    } catch (error) {
      setState({ phase: "error", code: error instanceof ApiError ? error.code : "UNAVAILABLE" });
    }
  }, [game]);

  useEffect(() => {
    // Defer the initial read out of the synchronous effect body.
    void Promise.resolve().then(() => { void load(); });
  }, [load]);

  // Legacy games remain accessible through their existing deep links, without
  // advertising them as a supported workspace for new users.
  const games: readonly ("ALL" | Game)[] = ["ALL", ...ACTIVE_GAME_CODES, ...(game === "GA" ? [game] : [])];
  return (
    <div className={styles.collection}>
      <h2>Your collection</h2>
      <nav className={styles.gameTabs} aria-label="Collection game">
        {games.map((code) => (
          // A same-path game change deliberately reloads the URL so the
          // shared workspace navigation and this private read stay in sync.
          <a key={code} href={collectionHref(code === "ALL" ? undefined : code)} aria-current={code === (game ?? "ALL") ? "page" : undefined}>
            {GAME_LABELS[code]}
          </a>
        ))}
      </nav>
      {state.phase === "loading" ? <p role="status">Loading your collection…</p> : state.phase === "error" ? (
        <div className="notice danger" role="alert">
          <p>Your collection could not be loaded right now.</p>
          <button type="button" className="button" onClick={() => void load()}>Retry</button>
        </div>
      ) : (
        <CollectionDetails valuation={state.valuation} onChanged={() => void load(false)} {...(variantId ? { variantId } : {})} {...(game ? { game } : {})} />
      )}
    </div>
  );
}

function collectionHref(game?: Game, variantId?: string) {
  const query = new URLSearchParams();
  if (game) query.set("game", game);
  if (variantId) query.set("variant_id", variantId);
  return `/collection${query.size ? `?${query.toString()}` : ""}`;
}

function CollectionDetails({ valuation, variantId, game, onChanged }: { valuation: InventoryValuation; variantId?: string; game?: Game; onChanged: () => void }) {
  return (
    <>
      <ValuationSummary valuation={valuation} />
      <section className="panel" aria-label="Your copies by card">
        <h3>Your copies</h3>
        {valuation.references.length === 0 ? (
          <p className="support">You have no copies yet.</p>
        ) : (
          <ul className={styles.variantList}>
            {valuation.references.map(({ variant_id, reference }) => (
              <li key={variant_id}>
                <Link href={collectionHref(game, variant_id)} aria-current={variant_id === variantId ? "page" : undefined}>
                  <span className={styles.variantId}>{variant_id}</span>
                  <span className="support">
                    {reference ? (reference.freshness === "STALE" ? "Stale reference" : "Priced reference") : "Not valued"}
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </section>
      {variantId ? (
        <LotPanel key={variantId} variantId={variantId} onChanged={onChanged} {...(game ? { game } : {})} />
      ) : (
        <p className="support">Select a card above to view and manage its lots.</p>
      )}
    </>
  );
}
