"use client";

import { useState } from "react";
import type { BuyerReservation } from "../../contracts/deals";
import { apiSend, ApiError, conflictMessage, idempotencyKey } from "../collection/http";
import { CONDITION_LABELS, formatCents } from "../collection/money";
import styles from "../collection/financial.module.css";

function statusLabel(status: BuyerReservation["status"]): string {
  return status === "PENDING" ? "Pending" : status === "COMPLETED" ? "Completed" : "Cancelled";
}

// Buyer-safe reservation view. It shows only the agreed deal terms and the
// buyer's own acquisition; seller lots, costs and history are never fetched,
// rendered or requested here.
export function BuyerReservationPanel({ reservation, onChanged }: { reservation: BuyerReservation; onChanged: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function confirm() {
    setBusy(true); setError("");
    try {
      await apiSend(`/api/transactions/${reservation.reservation_id}/confirm`, {
        reservation_id: reservation.reservation_id,
        expected_version: reservation.version,
        confirmed_quantity: reservation.quantity,
        confirmed_unit_price_cents: reservation.agreed_unit_price_cents,
        idempotency_key: idempotencyKey(),
      });
      onChanged();
    } catch (e) {
      setError(e instanceof ApiError ? conflictMessage(e.code) : "Could not confirm this transaction.");
    } finally {
      setBusy(false);
    }
  }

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

      {reservation.status === "COMPLETED" && reservation.acquisition && (
        <section className="panel" aria-label="Your acquisition">
          <h3>Your acquisition</h3>
          <p className="support">
            Added to your collection at the agreed price: {reservation.acquisition.quantity}{" "}
            {CONDITION_LABELS[reservation.acquisition.condition] ?? reservation.acquisition.condition} copy at{" "}
            {formatCents(reservation.acquisition.unit_cost_cents)} each.
          </p>
        </section>
      )}

      {reservation.status === "PENDING" && (
        <div className="actions" aria-label="Pending transaction actions">
          <button type="button" className="button primary" disabled={busy} onClick={() => void confirm()}>
            Confirm purchase
          </button>
          <button type="button" className="button" disabled={busy} onClick={() => void cancel()}>
            Cancel
          </button>
          <p className="support">Confirming moves the agreed quantity to your collection exactly once. Cancelling releases the reservation without transferring stock.</p>
        </div>
      )}
      {reservation.status === "COMPLETED" && reservation.completed_cause && (
        <p className="support">Completed {reservation.completed_cause === "DUE_TRANSFER" ? "automatically at the due time" : "by buyer confirmation"}.</p>
      )}
      {error && <p role="alert" className="notice danger">{error}</p>}
    </section>
  );
}
