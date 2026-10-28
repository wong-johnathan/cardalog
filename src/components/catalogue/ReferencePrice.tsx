import styles from "./catalogue.module.css";
import type { ReferenceQuote } from "./types";
import { formatAsOf, formatCents } from "./money";

// Honest reference-quote disclosure. Never describes a finish-scoped snapshot
// as condition-specific or as a locally realizable sale value, and never folds
// a stale quote into a current figure.
export function ReferencePrice({ reference }: { reference: ReferenceQuote | null }) {
  if (!reference) {
    return (
      <p className={styles.reference}>
        <span className={styles.referenceState}>Reference price unavailable</span>
        <span className={styles.referenceMeta}>No eligible USD quote for this variant.</span>
      </p>
    );
  }
  const stale = reference.freshness === "STALE";
  return (
    <p className={styles.reference}>
      <span className={styles.referenceAmount}>
        {formatCents(reference.value.amount_cents)}
        {stale && <span className={styles.staleBadge}>stale</span>}
      </span>
      <span className={styles.referenceMeta}>
        {reference.source} · {reference.quote_type.toLowerCase()} · {reference.currency} · as of {formatAsOf(reference.as_of)}
      </span>
      <span className={styles.referenceMeta}>
        {stale ? "Stale reference (>24h) — shown separately, not as a current value." : "Current reference."}{" "}
        Finish-scoped only; not a condition-specific or realizable sale price.
      </span>
    </p>
  );
}
