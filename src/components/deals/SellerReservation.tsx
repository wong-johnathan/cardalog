"use client";

import { useState } from "react";
import type { AdjustPreview, SellerReservation } from "../../contracts/deals";
import { apiGet, apiSend, ApiError, conflictMessage, idempotencyKey } from "../collection/http";
import { CONDITION_LABELS, costProvenanceLabel, formatCents } from "../collection/money";
import styles from "../collection/financial.module.css";

function statusLabel(status: SellerReservation["status"]): string {
  return status === "PENDING" ? "Pending" : status === "COMPLETED" ? "Completed" : "Cancelled";
}

// Seller-private reservation view. Allocation/cost totals are owner-only and
// must never reach a buyer. Adjust/cancel here consume the delivered service
// layer; no guarded write recipe is invoked from the browser.
export function SellerReservationPanel({ reservation, onChanged }: { reservation: SellerReservation; onChanged: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const revision = reservation.current_revision;

  async function cancel() {
    setBusy(true); setError("");
    try {
      await apiSend(`/api/transactions/${reservation.reservation_id}/cancel`, {
        reservation_id: reservation.reservation_id,
        expected_version: reservation.version,
        idempotency_key: idempotencyKey(),
      });
      onChanged();
    } catch (e) {
      setError(e instanceof ApiError ? conflictMessage(e.code) : "Could not cancel this transaction.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="panel" aria-label="Transaction">
      <h2>Transaction</h2>
      <p className="support">Status: {statusLabel(reservation.status)}</p>
      <dl className={styles.dealFacts}>
        <div><dt>Quantity</dt><dd>{reservation.quantity}</dd></div>
        <div><dt>Condition</dt><dd>{CONDITION_LABELS[reservation.condition] ?? reservation.condition}</dd></div>
        <div><dt>Agreed unit price</dt><dd>{formatCents(reservation.agreed_unit_price_cents)}</dd></div>
        <div><dt>Agreed total</dt><dd>{formatCents((BigInt(reservation.agreed_unit_price_cents) * BigInt(reservation.quantity)).toString())}</dd></div>
        <div><dt>Marked sold</dt><dd><time dateTime={reservation.sold_at}>{reservation.sold_at.slice(0, 10)}</time></dd></div>
        <div><dt>Due</dt><dd><time dateTime={reservation.due_at}>{reservation.due_at.slice(0, 10)}</time></dd></div>
      </dl>

      <section className="panel" aria-label="Cost reconciliation for this reservation">
        <h3>Allocated cost</h3>
        <p className="support">Revision {revision.revision_no} · {revision.cause}</p>
        <dl className={styles.dealFacts}>
          <div><dt>Effective cost total</dt><dd>{formatCents(revision.effective_cost_total_cents)}</dd></div>
          <div><dt>Recorded-cost copies</dt><dd>{revision.recorded_quantity}</dd></div>
          <div><dt>Defaulted-cost copies</dt><dd>{revision.defaulted_quantity}</dd></div>
        </dl>
        {revision.defaulted_quantity > 0 && (
          <p className="support">Copies with no recorded cost use an effective $0.00 (defaulted), never a quote-derived cost.</p>
        )}
      </section>

      {reservation.status === "PENDING" && (
        <>
          <AdjustFlow reservation={reservation} onDone={onChanged} />
          <div className="actions" aria-label="Pending transaction actions">
            <button type="button" className="button" disabled={busy} onClick={() => void cancel()}>
              Cancel
            </button>
          </div>
        </>
      )}
      {error && <p role="alert" className="notice danger">{error}</p>}
    </section>
  );
}

type CollectionLots = { stock_version: number };

function AdjustFlow({ reservation, onDone }: { reservation: SellerReservation; onDone: () => void }) {
  const [quantity, setQuantity] = useState("");
  const [preview, setPreview] = useState<AdjustPreview | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function runPreview() {
    const qty = Number(quantity);
    if (!Number.isInteger(qty) || qty < 1) { setError("Quantity must be a whole number of at least 1."); return; }
    if (qty === reservation.quantity) { setError("The new quantity must differ from the current quantity."); return; }
    setBusy(true); setError("");
    try {
      // expected_stock_version is not part of the seller status read model, so
      // the owner reads their own collection state for the same variant.
      const lots = await apiGet<CollectionLots>(`/api/collection/lots?variant_id=${encodeURIComponent(reservation.variant_id)}`);
      setPreview(await apiSend<AdjustPreview>(`/api/transactions/${reservation.reservation_id}/preview`, {
        reservation_id: reservation.reservation_id,
        quantity: qty,
        expected_reservation_version: reservation.version,
        expected_stock_version: lots.stock_version,
      }));
    } catch (e) {
      setError(e instanceof ApiError ? conflictMessage(e.code) : "Could not preview this adjustment.");
    } finally {
      setBusy(false);
    }
  }

  async function commit() {
    if (!preview) return;
    setBusy(true); setError("");
    try {
      await apiSend(`/api/transactions/${reservation.reservation_id}/adjust`, {
        preview_token: preview.preview_token,
        idempotency_key: idempotencyKey(),
      });
      setPreview(null); setQuantity("");
      onDone();
    } catch (e) {
      setError(e instanceof ApiError ? conflictMessage(e.code) : "The adjustment was not applied.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className={styles.inlineForm} onSubmit={(e) => { e.preventDefault(); void runPreview(); }} aria-label="Adjust quantity">
      <h3>Adjust quantity</h3>
      <div className="field"><label htmlFor="adjust-qty">New quantity</label>
        <input id="adjust-qty" inputMode="numeric" value={quantity} onChange={(e) => setQuantity(e.target.value)} /></div>
      {error && <p role="alert" className="notice danger">{error}</p>}
      <button type="submit" className="button" disabled={busy}>{busy ? "Previewing…" : "Preview adjustment"}</button>

      {preview && (
        <div className={styles.preview} role="status" aria-label="Adjustment preview">
          <p>
            New quantity {preview.quantity} · effective cost {formatCents(preview.effective_cost_total_cents)} ·{" "}
            recorded {preview.recorded_quantity} / defaulted {preview.defaulted_quantity}.
          </p>
          <ul>
            {preview.allocations.map((a) => (
              <li key={a.lot_id}>{CONDITION_LABELS[a.condition] ?? a.condition} × {a.quantity} — {costProvenanceLabel(a.cost_provenance)}</li>
            ))}
          </ul>
          <div className="actions">
            <button type="button" className="button primary" onClick={() => void commit()} disabled={busy}>Confirm adjustment</button>
            <button type="button" className="button" onClick={() => setPreview(null)} disabled={busy}>Cancel</button>
          </div>
        </div>
      )}
    </form>
  );
}
