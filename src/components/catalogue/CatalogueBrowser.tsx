"use client";

import { useEffect, useId, useRef, useState } from "react";
import { FiltersSort } from "../filters/FiltersSort";
import { catalogueGet, ApiError, ResponseGate } from "./http";
import {
  COMMON_FACETS, SORTS, defaultQuery, serializeQuery, toApiParams,
  viewFromNormalized, queryFromRecord, gameFacets, appliedFacetCount, hasNarrowingFilters,
  type ViewQuery,
} from "./query";
import type { BrowseResponse, PublicCard } from "./types";
import { CardGrid } from "./CardGrid";
import { catalogueModeLabel, GAME_LABELS } from "./money";
import { CatalogueTabs } from "./CatalogueTabs";
import { FACET_LABELS } from "../../games";
import { GAME_CONTEXT_EVENT } from "../shell/game-navigation";
import styles from "./catalogue.module.css";

type View = Readonly<{ query: ViewQuery; rows: readonly PublicCard[]; total: number; mode: string; notice: string }>;

export type CatalogueBrowserProps = Readonly<{
  initialQuery: ViewQuery;
  initialRows: readonly PublicCard[];
  initialTotal: number;
  initialMode: string;
  initialNotice: string;
  showTabs?: boolean;
}>;

export function CatalogueBrowser({ initialQuery, initialRows, initialTotal, initialMode, initialNotice, showTabs = false }: CatalogueBrowserProps) {
  const id = useId();
  const gate = useRef(new ResponseGate());
  const cache = useRef(new Map<string, View>());
  const [view, setView] = useState<View>({ query: initialQuery, rows: initialRows, total: initialTotal, mode: initialMode, notice: initialNotice });
  const [searchDraft, setSearchDraft] = useState(initialQuery.q);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<ViewQuery | null>(null);
  const [announcement, setAnnouncement] = useState("");

  const store = (next: View) => {
    setView(next);
    cache.current.set(serializeQuery(next.query), next);
  };

  // Committed view change: latest-response-wins fetch; older responses cannot
  // overwrite a newer view. Failure retains the last valid view.
  const commit = async (next: ViewQuery, pushHistory = true): Promise<boolean> => {
    const token = gate.current.next();
    setBusy(true);
    setFailure(null);
    try {
      const response = await catalogueGet<BrowseResponse>(`/api/catalogue?${toApiParams(next).toString()}`);
      if (token !== gate.current.current()) return true; // superseded by a newer request
      const normalized = viewFromNormalized(response.query, next.q);
      store({ query: normalized, rows: response.rows, total: response.total, mode: response.mode, notice: response.notice });
      if (response.cleared_facets.length > 0) {
        setAnnouncement(`Cleared filters not supported for ${GAME_LABELS[normalized.game] ?? normalized.game}: ${response.cleared_facets.join(", ")}.`);
      } else {
        setAnnouncement("");
      }
      if (pushHistory) {
        window.history.pushState(null, "", `/catalogue?${serializeQuery(normalized)}`);
        window.dispatchEvent(new Event(GAME_CONTEXT_EVENT));
      }
      return true;
    } catch (error) {
      if (token !== gate.current.current()) return true;
      setFailure(next);
      setAnnouncement(`Could not load the requested view (${error instanceof ApiError ? error.code : "UNAVAILABLE"}).`);
      return false;
    } finally {
      if (token === gate.current.current()) setBusy(false);
    }
  };

  // Browser Back: restore the cached committed view for the popped URL.
  useEffect(() => {
    cache.current.set(serializeQuery(initialQuery), { query: initialQuery, rows: initialRows, total: initialTotal, mode: initialMode, notice: initialNotice });
    const onPop = () => {
      // A pop is itself the newest navigation. Invalidate any read started for
      // the URL we just left so its late response cannot overwrite this view.
      gate.current.next();
      setBusy(false);
      const params = new URLSearchParams(window.location.search);
      const parsed = queryFromRecord(Object.fromEntries(params.entries()));
      const key = serializeQuery(parsed);
      setSearchDraft(parsed.q);
      const hit = cache.current.get(key);
      if (hit && hit.mode === "fixture") {
        setView(hit);
        setSearchDraft(hit.query.q);
        setFailure(null);
        setAnnouncement("");
      } else {
        // The browser already changed history; loading a cache miss must not
        // append another entry for that same popped URL.
        void commit(parsed, false);
      }
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialQuery, initialRows, initialTotal, initialMode, initialNotice]);

  const onSearch = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const q = searchDraft.trim();
    let sort = view.query.sort;
    if (q && sort === "name") sort = "relevance";
    else if (!q && sort === "relevance") sort = "name";
    void commit({ ...view.query, q, sort, page: 1, facets: view.query.facets });
  };

  const apply = async (draft: ViewQuery): Promise<void> => {
    const facets: Record<string, string> = {};
    for (const [key, value] of Object.entries(draft.facets)) if (value !== "") facets[key] = value;
    const ok = await commit({ ...draft, q: view.query.q, page: 1, facets });
    if (!ok) throw new Error("APPLY_FAILED");
  };

  const clear = async (): Promise<void> => {
    const ok = await commit({ ...view.query, game: "ALL", page: 1, facets: {} });
    if (!ok) throw new Error("CLEAR_FAILED");
  };

  const defaults = defaultQuery(view.query.q);
  const count = appliedFacetCount(view.query);
  const sortLabel = SORTS.find(([value]) => value === view.query.sort)?.[1] ?? view.query.sort;
  const summary = `${GAME_LABELS[view.query.game] ?? view.query.game} · ${sortLabel}`;

  const facetsFor = (draft: ViewQuery) => [...COMMON_FACETS, ...gameFacets(draft.game)];

  return (
    <section className={styles.browser} aria-busy={busy}>
      {showTabs && <CatalogueTabs active="cards" game={view.query.game} />}
      <div className={styles.toolbar}>
        <form role="search" className={styles.searchForm} onSubmit={onSearch}>
          <label htmlFor={`${id}-search`}>Search cards</label>
          <div className={styles.searchRow}>
            <input
              id={`${id}-search`}
              type="search"
              value={searchDraft}
              onChange={(e) => setSearchDraft(e.target.value)}
              placeholder={view.mode === "live" ? "Card name" : "Name or face text"}
            />
            <button type="submit">Search</button>
          </div>
        </form>
        <FiltersSort<ViewQuery>
          applied={view.query}
          defaults={defaults}
          count={count}
          summary={summary}
          onApply={apply}
          onClear={clear}
        >
          {(draft, update) => (
            <>
              <div className="field">
                <label htmlFor={`${id}-sort`}>Sort</label>
                <select id={`${id}-sort`} value={draft.sort} onChange={(e) => update({ ...draft, sort: e.target.value })}>
                  {SORTS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                </select>
              </div>
              {facetsFor(draft).map((key) => (
                <div className="field" key={key}>
                  <label htmlFor={`${id}-${key}`}>{FACET_LABELS[key] ?? key}</label>
                  <input
                    id={`${id}-${key}`}
                    value={draft.facets[key] ?? ""}
                    onChange={(e) => update({ ...draft, facets: { ...draft.facets, [key]: e.target.value } })}
                  />
                </div>
              ))}
            </>
          )}
        </FiltersSort>
      </div>

      {announcement && !busy && <p role="status" className={styles.announcement}>{announcement}</p>}

      <div className={styles.resultHeader}>
        <p className="support">
          <strong>{view.total}</strong> {view.total === 1 ? "result" : "results"}
          {view.query.q ? <> for “{view.query.q}”</> : null}
          {" · "}English physical singles · USD references
        </p>
        <p className="support">{catalogueModeLabel(view.mode)} · {view.notice}</p>
      </div>

      {failure && (
        <div className="notice danger" role="alert">
          <p>The requested view could not be loaded. Showing your previous results, which do not match the failed request.</p>
          <div className="actions">
            <button type="button" className="button" onClick={() => void commit(failure)}>Retry</button>
          </div>
        </div>
      )}

      <div aria-live="polite" aria-atomic="true">
        {busy ? <p className="support">Loading the requested view…</p> : null}
      </div>

      <CardGrid
        rows={view.rows}
        emptyNote={hasNarrowingFilters(view.query) || view.query.q ? "No cards match this search. Clear filters or try another search." : "No cards are available."}
      />

      <Pagination query={view.query} total={view.total} onPage={(page) => void commit({ ...view.query, page })} />
    </section>
  );
}

function Pagination({ query, total, onPage }: { query: ViewQuery; total: number; onPage: (page: number) => void }) {
  const pages = Math.max(1, Math.ceil(total / query.page_size));
  return (
    <nav className={styles.pagination} aria-label="Catalogue pages">
      <button type="button" disabled={query.page <= 1} onClick={() => onPage(query.page - 1)}>Previous</button>
      <span aria-live="polite">Page {query.page} of {pages}</span>
      <button type="button" disabled={query.page >= pages} onClick={() => onPage(query.page + 1)}>Next</button>
    </nav>
  );
}
