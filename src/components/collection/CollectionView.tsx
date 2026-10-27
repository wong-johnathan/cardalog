"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import type { InventoryValuation } from "../../contracts/inventory";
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
export function CollectionView({ variantId }: { variantId?: string }) {
  const [state, setState] = useState<LoadState>({ phase: "loading" });

  const load = useCallback(async () => {
    setState({ phase: "loading" });
    try {
      const valuation = await apiGet<InventoryValuation>("/api/collection/valuation");
      setState({ phase: "ready", valuation });
    } catch (error) {
      setState({ phase: "error", code: error instanceof ApiError ? error.code : "UNAVAILABLE" });
    }
  }, []);

  useEffect(() => {
    // Defer the initial read out of the synchronous effect body.
    void Promise.resolve().then(() => { void load(); });
  }, [load]);

  if (state.phase === "loading") {
    return <p role="status">Loading your collection…</p>;
  }
  if (state.phase === "error") {
    return (
      <div className="notice danger" role="alert">
        <p>Your collection could not be loaded right now.</p>
        <button type="button" className="button" onClick={() => void load()}>
          Retry
        </button>
      </div>
    );
  }

  const valuation = state.valuation;
  return (
    <div className={styles.collection}>
      <h2>Your collection</h2>
      <ValuationSummary valuation={valuation} />
      <section className="panel" aria-label="Your copies by card">
        <h3>Your copies</h3>
        {valuation.references.length === 0 ? (
          <p className="support">You have no copies yet.</p>
        ) : (
          <ul className={styles.variantList}>
            {valuation.references.map(({ variant_id, reference }) => (
              <li key={variant_id}>
                <Link href={`/collection?variant_id=${encodeURIComponent(variant_id)}`} aria-current={variant_id === variantId ? "page" : undefined}>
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
        <LotPanel variantId={variantId} />
      ) : (
        <p className="support">Select a card above to view and manage its lots.</p>
      )}
    </div>
  );
}
