"use client";

import { useCallback, useEffect, useState } from "react";
import type { BuyerReservation, SellerReservation } from "../../contracts/deals";
import { apiGet, ApiError } from "../collection/http";
import { SellerReservationPanel } from "./SellerReservation";
import { BuyerReservationPanel } from "./BuyerReservation";

type Load =
  | { phase: "loading" }
  | { phase: "ready"; data: BuyerReservation | SellerReservation }
  | { phase: "error"; code: string };

function isSeller(data: BuyerReservation | SellerReservation): data is SellerReservation {
  return "current_revision" in data;
}

// Single reservation read. The server decides which projection the caller may
// see (buyer-safe by default, seller-private only for the seller); the client
// never requests the other party's view and never fabricates seller cost for a
// buyer.
export function TransactionView({ reservationId }: { reservationId: string }) {
  const [load, setLoad] = useState<Load>({ phase: "loading" });

  const refresh = useCallback(async () => {
    setLoad({ phase: "loading" });
    try {
      const data = await apiGet<BuyerReservation | SellerReservation>(
        `/api/transactions/status?reservation_id=${encodeURIComponent(reservationId)}`,
      );
      setLoad({ phase: "ready", data });
    } catch (e) {
      setLoad({ phase: "error", code: e instanceof ApiError ? e.code : "UNAVAILABLE" });
    }
  }, [reservationId]);

  useEffect(() => {
    // Defer the initial read out of the synchronous effect body.
    void Promise.resolve().then(() => { void refresh(); });
  }, [refresh]);

  if (load.phase === "loading") return <p role="status">Loading transaction…</p>;
  if (load.phase === "error") {
    return (
      <div className="notice danger" role="alert">
        <p>This transaction could not be loaded, or you do not have access to it.</p>
        <button type="button" className="button" onClick={() => void refresh()}>Retry</button>
      </div>
    );
  }
  return isSeller(load.data)
    ? <SellerReservationPanel reservation={load.data} onChanged={() => void refresh()} />
    : <BuyerReservationPanel reservation={load.data} onChanged={() => void refresh()} />;
}
