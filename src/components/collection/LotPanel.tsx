"use client";

import { useCallback, useEffect, useId, useMemo, useState } from "react";
import type { PrivateLot } from "../../contracts/inventory";
import type { Game } from "../../contracts/common";
import type { AffectedReservation } from "../../contracts/deals";
import { apiGet, apiSend, ApiError, conflictMessage, idempotencyKey } from "./http";
import { CONDITION_LABELS, costProvenanceLabel, costProvenanceNote, formatCents } from "./money";
import styles from "./financial.module.css";

// Server-authoritative owner-only collection state for ONE variant, exactly the
// shape the delivered READ endpoint returns. The browser-safe contract does not
// export this read model, so the client re-states the documented JSON shape;
// it adds no fields and no write truth.
type Cost = PrivateLot["cost"];
type Condition = PrivateLot["condition"];

type CollectionState = {
  stock_version: number;
  keep: number;
  lots: PrivateLot[];
  owned: number;
  offered: number;
  reserved: number;
  removable: number;
  retained: number;
};

type Load =
  | { phase: "loading" }
  | { phase: "ready"; state: CollectionState }
  | { phase: "error"; code: string };

// Parse a decimal USD input into integer cents, keeping "unknown" distinct from
// "zero" and rejecting floats/excess precision rather than coercing.
type CostParse =
  | { kind: "unknown" }
  | { kind: "cents"; cents: string }
  | { kind: "invalid" };
function parseCents(input: string): CostParse {
  const trimmed = input.trim();
  if (trimmed === "") return { kind: "unknown" };
  if (!/^\d+(\.\d{1,2})?$/.test(trimmed)) return { kind: "invalid" };
  const [whole, frac = ""] = trimmed.split(".");
  const raw = whole + frac.padEnd(2, "0");
  const cents = raw.replace(/^0+(?=\d)/, "");
  try {
    if (BigInt(cents) > 1_000_000_000n) return { kind: "invalid" };
  } catch {
    return { kind: "invalid" };
  }
  return { kind: "cents", cents };
}

function costFromParse(parsed: CostParse): Cost | null {
  if (parsed.kind === "invalid") return null;
  if (parsed.kind === "unknown") return { unit_cost: null, cost_provenance: "UNKNOWN" };
  if (parsed.cents === "0") return { unit_cost: { amount_cents: "0", currency: "USD" }, cost_provenance: "RECORDED_ZERO" };
  return { unit_cost: { amount_cents: parsed.cents, currency: "USD" }, cost_provenance: "RECORDED" };
}

const CONDITIONS: Condition[] = ["NM", "LP", "MP", "HP", "DAMAGED"];

export function LotPanel({ variantId, game, onChanged }: { variantId: string; game?: Game; onChanged?: () => void }) {
  const [load, setLoad] = useState<Load>({ phase: "loading" });
  const [error, setError] = useState<string>("");

  const refresh = useCallback(async () => {
    setLoad({ phase: "loading" });
    try {
      const query = new URLSearchParams({ variant_id: variantId });
      if (game) query.set("game", game);
      const state = await apiGet<CollectionState>(`/api/collection/lots?${query.toString()}`);
      setLoad({ phase: "ready", state });
    } catch (e) {
      setLoad({ phase: "error", code: e instanceof ApiError ? e.code : "UNAVAILABLE" });
    }
  }, [variantId, game]);

  useEffect(() => {
    // Defer the initial read out of the synchronous effect body.
    void Promise.resolve().then(() => { void refresh(); });
  }, [refresh]);

  const refreshAfterMutation = () => { void refresh(); onChanged?.(); };

  if (load.phase === "loading") return <p role="status">Loading this card’s lots…</p>;
  if (load.phase === "error") {
    return (
      <div className="notice danger" role="alert">
        <p>{load.code === "NOT_FOUND" && game ? "This card does not belong to the selected game or is unavailable." : "These lots could not be loaded."}</p>
        {load.code !== "NOT_FOUND" && <button type="button" className="button" onClick={() => void refresh()}>Retry</button>}
      </div>
    );
  }

  const state = load.state;
  return (
    <section className="panel" aria-label="Lots for this card">
      <h3>Lots for this card</h3>
      <p className="support">
        Owned {state.owned} · Offered {state.offered} · Reserved {state.reserved} · Retained after keep {state.retained} · Removable {state.removable}
      </p>
      <KeepForm variantId={variantId} stockVersion={state.stock_version} keep={state.keep} onDone={refreshAfterMutation} onError={setError} />
      {error && <p role="alert" className="notice danger">{error}</p>}
      {state.lots.length === 0 ? (
        <p className="support">No lots yet for this card.</p>
      ) : (
        <table className={styles.lotTable}>
          <caption className={styles.visuallyHidden}>Acquisition lots</caption>
          <thead>
            <tr><th scope="col">Condition</th><th scope="col">Quantity</th><th scope="col">Unit cost</th><th scope="col">Acquired</th><th scope="col">Actions</th></tr>
          </thead>
          <tbody>
            {state.lots.map((lot) => (
              <LotRow key={lot.id} lot={lot} stockVersion={state.stock_version} onDone={refreshAfterMutation} />
            ))}
          </tbody>
        </table>
      )}
      <AddForm variantId={variantId} stockVersion={state.stock_version} onDone={refreshAfterMutation} />
      <StockOps variantId={variantId} stockVersion={state.stock_version} onDone={refreshAfterMutation} />
    </section>
  );
}

function LotRow({ lot, stockVersion, onDone }: { lot: PrivateLot; stockVersion: number; onDone: () => void }) {
  const [open, setOpen] = useState(false);
  const unitCost = lot.cost.unit_cost ? formatCents(lot.cost.unit_cost.amount_cents) : "—";
  return (
    <tr>
      <td>{CONDITION_LABELS[lot.condition] ?? lot.condition}</td>
      <td>{lot.quantity}</td>
      <td>
        <span>{unitCost}</span>
        <span className={`support ${styles.block}`}>{costProvenanceLabel(lot.cost.cost_provenance)}</span>
      </td>
      <td><time dateTime={lot.acquired_at}>{lot.acquired_at.slice(0, 10)}</time></td>
      <td>
        <button type="button" onClick={() => setOpen((v) => !v)} aria-expanded={open}>Correct cost</button>
        {open && (
          <CostCorrectionForm lot={lot} stockVersion={stockVersion} onDone={() => { setOpen(false); onDone(); }} />
        )}
      </td>
    </tr>
  );
}

function AddForm({ variantId, stockVersion, onDone }: { variantId: string; stockVersion: number; onDone: () => void }) {
  const id = useId();
  const [condition, setCondition] = useState<Condition>("NM");
  const [quantity, setQuantity] = useState("1");
  const [cost, setCost] = useState("");
  const [busy, setBusy] = useState(false);
  const [fieldError, setFieldError] = useState("");

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const qty = Number(quantity);
    if (!Number.isInteger(qty) || qty < 1 || qty > 1_000_000) { setFieldError("Quantity must be a whole number between 1 and 1000000."); return; }
    const parsed = parseCents(cost);
    if (parsed.kind === "invalid") { setFieldError("Cost must be a USD amount with at most two decimals (blank = unknown)."); return; }
    const costBody = costFromParse(parsed)!;
    setBusy(true); setFieldError("");
    try {
      await apiSend("/api/collection/lots", {
        variant_id: variantId, expected_stock_version: stockVersion, condition, quantity: qty,
        cost: costBody, idempotency_key: idempotencyKey(),
      });
      setCost(""); setQuantity("1");
      onDone();
    } catch (e) {
      setFieldError(e instanceof ApiError ? conflictMessage(e.code) : "Could not add copies. Try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className={styles.inlineForm} onSubmit={submit} aria-label="Add copies">
      <h4>Add copies</h4>
      <div className="field"><label htmlFor={`${id}-cond`}>Condition</label>
        <select id={`${id}-cond`} disabled={busy} value={condition} onChange={(e) => setCondition(e.target.value as Condition)}>{CONDITIONS.map((c) => <option key={c} value={c}>{CONDITION_LABELS[c]}</option>)}</select></div>
      <div className="field"><label htmlFor={`${id}-qty`}>Quantity</label>
        <input id={`${id}-qty`} disabled={busy} inputMode="numeric" value={quantity} onChange={(e) => setQuantity(e.target.value)} /></div>
      <div className="field"><label htmlFor={`${id}-cost`}>Unit cost (USD, blank = unknown)</label>
        <input id={`${id}-cost`} disabled={busy} inputMode="decimal" value={cost} onChange={(e) => setCost(e.target.value)} placeholder="e.g. 10.50" /></div>
      {fieldError && <p role="alert" className="notice danger">{fieldError}</p>}
      <button type="submit" className="button primary" disabled={busy}>{busy ? "Adding…" : "Add copies"}</button>
    </form>
  );
}

function KeepForm({ variantId, stockVersion, keep, onDone, onError }: { variantId: string; stockVersion: number; keep: number; onDone: () => void; onError: (m: string) => void }) {
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const trimmed = value.trim();
    let keepValue: number | null;
    if (trimmed === "") keepValue = null;
    else {
      const n = Number(trimmed);
      if (!Number.isInteger(n) || n < 0 || n > 1_000_000) { onError("Keep must be a whole number 0 or more, or blank to inherit."); return; }
      keepValue = n;
    }
    setBusy(true);
    try {
      await apiSend("/api/collection/keep", { variant_id: variantId, expected_stock_version: stockVersion, keep: keepValue, idempotency_key: idempotencyKey() }, "PUT");
      setValue("");
      onDone();
    } catch (e) {
      onError(e instanceof ApiError ? conflictMessage(e.code) : "Could not save keep override.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <form className={styles.inlineForm} onSubmit={submit} aria-label="Keep override">
      <div className="field"><label htmlFor="keep-input">Keep (blank = inherit {keep})</label>
        <input id="keep-input" inputMode="numeric" value={value} onChange={(e) => setValue(e.target.value)} placeholder={`inherit ${keep}`} /></div>
      <button type="submit" className="button" disabled={busy}>{busy ? "Saving…" : "Save keep"}</button>
    </form>
  );
}

type Op = "TRIM" | "REMOVE" | "RECLASSIFY";
type Preview = {
  operation: Op; variant_id: string; stock_version: number; owned: number; keep: number;
  offered: number; reserved: number; removable: number; retained: number;
  allocations: Array<{ lot_id: string; condition: string; quantity: number; cost: Cost; expected_lot_version: number; expected_cost_version: number }>;
  preview_token: string; expires_at: string;
};

function StockOps({ variantId, stockVersion, onDone }: { variantId: string; stockVersion: number; onDone: () => void }) {
  const [op, setOp] = useState<Op>("TRIM");
  const [condition, setCondition] = useState<Condition>("NM");
  const [toCondition, setToCondition] = useState<Condition>("LP");
  const [quantity, setQuantity] = useState("1");
  const [preview, setPreview] = useState<Preview | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function runPreview() {
    const qty = Number(quantity);
    if ((op === "REMOVE" || op === "RECLASSIFY") && (!Number.isInteger(qty) || qty < 1)) { setError("Quantity must be a whole number of at least 1."); return; }
    const body: Record<string, unknown> = { variant_id: variantId, expected_stock_version: stockVersion, operation: op };
    if (op === "REMOVE") { body.condition = condition; body.quantity = qty; }
    if (op === "RECLASSIFY") { body.condition = condition; body.to_condition = toCondition; body.quantity = qty; }
    setBusy(true); setError("");
    try {
      setPreview(await apiSend<Preview>("/api/collection/preview", body));
    } catch (e) {
      setError(e instanceof ApiError ? conflictMessage(e.code) : "Could not preview this change.");
    } finally {
      setBusy(false);
    }
  }

  async function commit() {
    if (!preview) return;
    setBusy(true); setError("");
    try {
      await apiSend(`/api/collection/${op.toLowerCase()}`, { preview_token: preview.preview_token, idempotency_key: idempotencyKey() });
      setPreview(null); setQuantity("1");
      onDone();
    } catch (e) {
      setError(e instanceof ApiError ? conflictMessage(e.code) : "The change was not applied. Refresh and try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className={styles.inlineForm} onSubmit={(e) => { e.preventDefault(); void runPreview(); }} aria-label="Trim, remove or reclassify">
      <h4>Trim, remove or reclassify</h4>
      <div className="field"><label htmlFor="op">Operation</label>
        <select id="op" value={op} onChange={(e) => { setOp(e.target.value as Op); setPreview(null); }}>
          <option value="TRIM">Trim surplus</option>
          <option value="REMOVE">Remove copies</option>
          <option value="RECLASSIFY">Reclassify condition</option>
        </select></div>
      {op !== "TRIM" && (
        <div className="field"><label htmlFor="op-cond">From condition</label>
          <select id="op-cond" value={condition} onChange={(e) => setCondition(e.target.value as Condition)}>{CONDITIONS.map((c) => <option key={c} value={c}>{CONDITION_LABELS[c]}</option>)}</select></div>
      )}
      {op === "RECLASSIFY" && (
        <div className="field"><label htmlFor="op-tocond">To condition</label>
          <select id="op-tocond" value={toCondition} onChange={(e) => setToCondition(e.target.value as Condition)}>{CONDITIONS.filter((c) => c !== condition).map((c) => <option key={c} value={c}>{CONDITION_LABELS[c]}</option>)}</select></div>
      )}
      {op !== "TRIM" && (
        <div className="field"><label htmlFor="op-qty">Quantity</label>
          <input id="op-qty" inputMode="numeric" value={quantity} onChange={(e) => setQuantity(e.target.value)} /></div>
      )}
      {error && <p role="alert" className="notice danger">{error}</p>}
      <button type="submit" className="button" disabled={busy}>{busy ? "Previewing…" : "Preview"}</button>

      {preview && (
        <div className={styles.preview} role="status" aria-label="Preview result">
          <p>Preview: owned {preview.owned}, keep {preview.keep}, reserved {preview.reserved}, removable {preview.removable}, retained {preview.retained}.</p>
          {preview.allocations.length > 0 && (
            <ul>{preview.allocations.map((a) => (
              <li key={a.lot_id}>{CONDITION_LABELS[a.condition] ?? a.condition} × {a.quantity} — {costProvenanceLabel(a.cost.cost_provenance)}</li>
            ))}</ul>
          )}
          <div className="actions">
            <button type="button" className="button primary" onClick={() => void commit()} disabled={busy}>Confirm</button>
            <button type="button" className="button" onClick={() => setPreview(null)} disabled={busy}>Cancel</button>
          </div>
        </div>
      )}
    </form>
  );
}

function CostCorrectionForm({ lot, stockVersion, onDone }: { lot: PrivateLot; stockVersion: number; onDone: () => void }) {
  const [cost, setCost] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [affected, setAffected] = useState<AffectedReservation[] | null>(null);
  const [commitToken, setCommitToken] = useState<string | null>(null);

  // A lot may be unpinned (ordinary correction) or pinned to pending
  // reservations (all-affected reconciliation). The same cost/reason input
  // drives either path; the server decides which applies.
  async function preview(e: React.FormEvent) {
    e.preventDefault();
    const parsed = parseCents(cost);
    if (parsed.kind === "invalid") { setError("Cost must be a USD amount with at most two decimals (blank = unknown)."); return; }
    const costBody = costFromParse(parsed)!;
    if (reason.trim().length === 0) { setError("A reason is required."); return; }
    const base = { lot_id: lot.id, expected_stock_version: stockVersion, expected_lot_version: lot.version, expected_cost_version: lot.cost_version, cost: costBody, reason: reason.trim() };
    setBusy(true); setError("");
    try {
      const { preview_token } = await apiSend<{ preview_token: string; reserved_cost_review?: boolean }>("/api/collection/lots/cost-preview", base);
      setCommitToken(preview_token);
      setAffected([]);
    } catch (e) {
      const code = e instanceof ApiError ? e.code : "UNAVAILABLE";
      if (code === "RESERVED_COST_REVIEW_REQUIRED") {
        try {
          const preview = await apiSend<{ preview_token: string; affected: AffectedReservation[] }>(
            `/api/transactions/${lot.id}/cost-correction`, base,
          );
          setCommitToken(preview.preview_token);
          setAffected(preview.affected);
        } catch (e2) {
          setError(e2 instanceof ApiError ? conflictMessage(e2.code) : "Could not preview the reserved-cost reconciliation.");
        }
      } else {
        setError(conflictMessage(code));
      }
    } finally {
      setBusy(false);
    }
  }

  async function commit() {
    if (!commitToken) return;
    const parsed = parseCents(cost);
    const costBody = costFromParse(parsed);
    if (!costBody) return;
    const base = { lot_id: lot.id, expected_stock_version: stockVersion, expected_lot_version: lot.version, expected_cost_version: lot.cost_version, cost: costBody, reason: reason.trim() };
    setBusy(true); setError("");
    try {
      if (affected && affected.length > 0) {
        await apiSend(`/api/transactions/${lot.id}/cost-correction`, { ...base, preview_token: commitToken, idempotency_key: idempotencyKey() });
      } else {
        await apiSend("/api/collection/lots", { ...base, preview_token: commitToken, idempotency_key: idempotencyKey() }, "PATCH");
      }
      setAffected(null); setCommitToken(null); setCost(""); setReason("");
      onDone();
    } catch (e) {
      setError(e instanceof ApiError ? conflictMessage(e.code) : "The correction was not applied.");
    } finally {
      setBusy(false);
    }
  }

  const note = useMemo(() => costProvenanceNote(lot.cost.cost_provenance), [lot.cost.cost_provenance]);
  return (
    <form className={styles.inlineForm} onSubmit={preview} aria-label="Correct cost">
      <p className="support">{note}</p>
      <div className="field"><label htmlFor="cc-cost">New unit cost (USD, blank = unknown)</label>
        <input id="cc-cost" inputMode="decimal" value={cost} onChange={(e) => setCost(e.target.value)} /></div>
      <div className="field"><label htmlFor="cc-reason">Reason</label>
        <input id="cc-reason" value={reason} onChange={(e) => setReason(e.target.value)} /></div>
      {error && <p role="alert" className="notice danger">{error}</p>}

      {affected !== null && (
        <div className={styles.preview} role="status" aria-label="Cost correction preview">
          {affected.length === 0 ? (
            <p>No active reservations are affected. The correction applies to this lot only.</p>
          ) : (
            <>
              <p>This lot is committed to {affected.length} pending {affected.length === 1 ? "reservation" : "reservations"}. Applying this correction will reconcile every affected reservation atomically:</p>
              <ul>
                {affected.map((a) => (
                  <li key={a.reservation_id}>
                    Reservation {a.reservation_id.slice(0, 8)}… × {a.quantity}: cost {formatCents(a.before_cost_total_cents)} → {formatCents(a.after_cost_total_cents)}
                  </li>
                ))}
              </ul>
            </>
          )}
          <div className="actions">
            <button type="button" className="button primary" onClick={() => void commit()} disabled={busy}>Confirm correction</button>
            <button type="button" className="button" onClick={() => { setAffected(null); setCommitToken(null); }} disabled={busy}>Cancel</button>
          </div>
        </div>
      )}
      {affected === null && <button type="submit" className="button" disabled={busy}>{busy ? "Previewing…" : "Preview correction"}</button>}
    </form>
  );
}
