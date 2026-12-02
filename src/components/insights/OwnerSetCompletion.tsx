"use client";

import { useEffect, useState } from "react";
import type { OwnerCompletion } from "../../contracts/owner-completion";
import { formatCents } from "../catalogue/money";
import styles from "./insights.module.css";

type State =
  | { kind: "loading" }
  | { kind: "signed-out" }
  | { kind: "error" }
  | { kind: "ready"; data: OwnerCompletion };

export function OwnerSetCompletion({
  identity,
  mode,
  includePromos,
}: {
  identity: string;
  mode: "PRINTINGS" | "ALL_FINISHES";
  includePromos: boolean;
}) {
  const [state, setState] = useState<State>({ kind: "loading" });

  useEffect(() => {
    const controller = new AbortController();
    const params = new URLSearchParams({ mode, include_promos: String(includePromos) });
    void fetch(`/api/catalogue/sets/${encodeURIComponent(identity)}/owner-completion?${params}`, {
      method: "GET",
      headers: { Accept: "application/json" },
      credentials: "same-origin",
      cache: "no-store",
      signal: controller.signal,
    })
      .then(async (response) => {
        if (response.status === 401) {
          setState({ kind: "signed-out" });
          return;
        }
        const body = (await response.json()) as { ok?: boolean; data?: OwnerCompletion };
        if (!response.ok || body.ok !== true || !body.data) {
          setState({ kind: "error" });
          return;
        }
        setState({ kind: "ready", data: body.data });
      })
      .catch((error: unknown) => {
        if (!(error instanceof DOMException && error.name === "AbortError")) setState({ kind: "error" });
      });
    return () => controller.abort();
  }, [identity, mode, includePromos]);

  return (
    <section className={`${styles.section} ${styles.privatePanel}`} aria-labelledby="owner-set-completion">
      <h2 id="owner-set-completion">Your private completion</h2>
      <p className="support">Loaded separately for the signed-in owner. Never included in public catalogue HTML or shared caches.</p>
      {state.kind === "loading" && <p role="status">Loading your private completion…</p>}
      {state.kind === "signed-out" && <p>Sign in to see your private completion.</p>}
      {state.kind === "error" && <p role="status">Private completion is unavailable. No ownership count or estimate is shown.</p>}
      {state.kind === "ready" && <OwnerCompletionResult data={state.data} />}
    </section>
  );
}

function OwnerCompletionResult({ data }: { data: OwnerCompletion }) {
  if (data.reason === "CATALOGUE_UNAVAILABLE" || data.denominator === null || data.owned_targets === null) {
    return <p role="status">Private completion is unavailable. No ownership count or estimate is shown.</p>;
  }

  const missingPrices = data.missing_price_targets ?? 0;
  return (
    <div>
      <p className={styles.denominator}><strong>{data.owned_targets} of {data.denominator} targets owned</strong></p>
      <p>{data.owned_eligible_variants ?? 0} eligible variants owned · {data.missing_count ?? 0} targets missing</p>
      <p>
        Estimated missing references: {data.missing_estimate ? formatCents(data.missing_estimate.amount_cents) : "unavailable"}
      </p>
      {data.estimate_reason === "MISSING_CURRENT_REFERENCE" && (
        <p className="support">
          {missingPrices} missing {missingPrices === 1 ? "target has" : "targets have"} no current eligible USD reference.
          {data.known_missing_subtotal ? <> Known priced portion: {formatCents(data.known_missing_subtotal.amount_cents)}.</> : null}
        </p>
      )}
      <p className="support">
        Remaining owner copies · English · {data.scope.mode === "PRINTINGS" ? "one target per printing" : "one target per finish"}
        {data.scope.include_promos ? " · promos included" : " · promos excluded"}. Reference prices are {data.mode === "live" ? "TCGCSV market references" : "synthetic fixture snapshots"}, not realizable sale value.
      </p>
    </div>
  );
}
