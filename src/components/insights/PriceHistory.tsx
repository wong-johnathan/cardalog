import styles from "./insights.module.css";
import type { HistoryDay } from "../catalogue/types";
import { formatCents } from "../catalogue/money";
import { PriceChart } from "./PriceChart";

const REASON_LABELS: Readonly<Record<string, string>> = Object.freeze({
  MISSING_DAY: "No observation this day",
  NON_USD: "Non-USD quote excluded",
  UNAVAILABLE: "No usable quote",
  INCOMPARABLE: "Multiple incompatible quotes",
  SEMANTICS_CHANGED: "Source semantics changed — segment break",
});

// USD reference history as an accessible table plus a chart. Non-USD quotes are
// excluded (never converted) and gaps are explicit — no point is synthesized.
export function PriceHistory({ variantId, days }: { variantId: string; days: readonly HistoryDay[] }) {
  return (
    <section className={styles.section} aria-labelledby={`history-${variantId.slice(0, 8)}`}>
      <h2 id={`history-${variantId.slice(0, 8)}`}>Reference history</h2>
      <PriceChart days={days} />
      <div className={styles.tableScroll}>
        <table className={styles.table}>
          <caption className="support">USD reference price history, one row per UTC calendar day.</caption>
          <thead>
            <tr>
              <th scope="col">Day (UTC)</th>
              <th scope="col">USD value</th>
              <th scope="col">Source</th>
              <th scope="col">Type</th>
              <th scope="col">As of</th>
              <th scope="col">Note</th>
            </tr>
          </thead>
          <tbody>
            {days.map((day) => {
              const point = day.points.length === 1 ? day.points[0]! : null;
              return (
                <tr key={day.day}>
                  <td>{day.day}</td>
                  <td>{point ? formatCents(point.value.amount_cents) : "—"}</td>
                  <td>{point ? point.source : "—"}</td>
                  <td>{point ? point.quote_type.toLowerCase() : "—"}</td>
                  <td>{point ? point.as_of : "—"}</td>
                  <td>{day.reason ? (REASON_LABELS[day.reason] ?? day.reason) : ""}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}
