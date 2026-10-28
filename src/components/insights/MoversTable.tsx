import Link from "next/link";
import styles from "./insights.module.css";
import type { MoverExcluded, MoverRow } from "../catalogue/types";
import { formatBasisPoints, formatCents, GAME_LABELS } from "../catalogue/money";

const EXCLUSION_LABELS: Readonly<Record<string, string>> = Object.freeze({
  MISSING_BASELINE: "No baseline quote at the window start",
  MISSING_CURRENT: "No current quote at the window end",
  ZERO_BASELINE: "Baseline is zero — percentage undefined",
  INCOMPARABLE: "Baseline and current quotes are not comparable",
  WINDOW_MISMATCH: "Quote does not match the requested window exactly",
});

export function MoversTable({
  rows,
  excluded,
  byId,
  from,
  to,
  rounding,
}: {
  rows: readonly MoverRow[];
  excluded: readonly MoverExcluded[];
  byId: Readonly<Record<string, { name: string; game: string }>>;
  from: string;
  to: string;
  rounding: string;
}) {
  return (
    <section className={styles.section} aria-labelledby="movers-table">
      <h2 id="movers-table">Price movers</h2>
      <p className="support">
        Window {from} → {to} (UTC). Percentage changes are signed basis points ({rounding.toLowerCase().replaceAll("_", " ")}). Only comparable USD finish-scoped windows are ranked.
      </p>
      {rows.length === 0 ? (
        <p role="status" className="support">No comparable movers in this window.</p>
      ) : (
        <div className={styles.tableScroll}>
          <table className={styles.table}>
            <caption className="support">USD price movers ranked by signed percentage change.</caption>
            <thead>
              <tr>
                <th scope="col">Card</th>
                <th scope="col">Game</th>
                <th scope="col">Change (USD)</th>
                <th scope="col">Change (%)</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => {
                const card = byId[row.id];
                return (
                  <tr key={row.id}>
                    <td>{card ? <Link href={`/cards/${encodeURIComponent(row.id)}`}>{card.name}</Link> : row.id}</td>
                    <td>{card ? (GAME_LABELS[card.game] ?? card.game) : "—"}</td>
                    <td>{formatCents(row.delta_cents)}</td>
                    <td>{formatBasisPoints(row.percent_basis_points)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {excluded.length > 0 && (
        <details className={styles.excluded}>
          <summary>Excluded {excluded.length} {excluded.length === 1 ? "variant" : "variants"}</summary>
          <ul>
            {excluded.map((item) => {
              const card = byId[item.id];
              return (
                <li key={item.id}>
                  {card ? <Link href={`/cards/${encodeURIComponent(item.id)}`}>{card.name}</Link> : item.id}
                  {" — "}{EXCLUSION_LABELS[item.reason] ?? item.reason}
                </li>
              );
            })}
          </ul>
        </details>
      )}
    </section>
  );
}
