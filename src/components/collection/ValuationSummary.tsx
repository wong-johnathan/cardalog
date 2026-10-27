"use client";

import type { InventoryValuation } from "../../contracts/inventory";
import { FinancialSummaries } from "../primitives/FinancialSummaries";
import { formatCents, valuationStatusLabel } from "./money";
import styles from "./financial.module.css";

// Owner-only current-reference valuation panel. All numbers are
// server-authoritative; this component only chooses labels and coverage
// wording. It never conflates stale, unvalued or missing quotes with zero, and
// never invents a realized gross figure the delivered read model does not
// expose.
export function ValuationSummary({ valuation }: { valuation: InventoryValuation }) {
  const pricedOfTotal = `${valuation.priced_quantity} of ${valuation.total_quantity}`;
  return (
    <section className={styles.valuation} aria-label="Collection value summary">
      <FinancialSummaries
        current={
          <div>
            <p className={styles.valueLarge}>
              {valuation.current_value ? formatCents(valuation.current_value.amount_cents) : "Unavailable"}
            </p>
            <p className="support" role="status" aria-label="Valuation status">
              {valuationStatusLabel(valuation.status)} · {pricedOfTotal} copies priced
            </p>
            {valuation.stale_value && (
              <p className="notice warning">
                Stale reference shown separately as a dated estimate (
                {formatCents(valuation.stale_value.amount_cents)} for {valuation.stale_quantity}{" "}
                {valuation.stale_quantity === 1 ? "copy" : "copies"}), never counted as current.
              </p>
            )}
            {valuation.unvalued_quantity > 0 && (
              <p className="notice">
                {valuation.unvalued_quantity}{" "}
                {valuation.unvalued_quantity === 1 ? "copy" : "copies"} not valued because no
                eligible current USD reference is available. These are not zero.
              </p>
            )}
            {valuation.status === "UNAVAILABLE" && valuation.total_quantity > 0 && (
              <p className="notice danger" role="status">
                Your inventory is non-empty but no copies can be valued right now, so no USD total
                is shown.
              </p>
            )}
          </div>
        }
        realized={
          <p className="notice" role="status">
            Realized gross trading P/L is not shown here yet: the delivered read model does not
            expose completed-sale ledger totals to this page. Completed transfers keep their own
            audit evidence and are never replayed.
          </p>
        }
      />
    </section>
  );
}
