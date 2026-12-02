"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { z } from "zod";
import { ModerationActionRequestSchema, ModerationActionSchema, ReportDetailSchema, ReportSchema, type Report, type ReportDetail } from "../../contracts/social";
import { formatCents } from "../catalogue/money";
import { PrivateWorkspace } from "./PrivateWorkspace";
import { errorMessage, mutationAttempt, readSocial, SocialRequestError, writeSocial, type PendingAttempt } from "./transport";
import styles from "./social.module.css";

export function ModerationPageView() {
  return <PrivateWorkspace operator>{() => <ModerationWorkspace />}</PrivateWorkspace>;
}

function ModerationWorkspace() {
  const [reports, setReports] = useState<Report[] | null>(null);
  const [reportId, setReportId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const generation = useRef(0);
  const refresh = useCallback(async () => {
    const request = ++generation.current;
    setBusy(true); setError("");
    try {
      const list = await readSocial("/api/reports", z.array(ReportSchema));
      if (request === generation.current) {
        setReports(list);
        setReportId(current => current && list.some(item => item.report_id === current) ? current : null);
      }
    } catch (err) {
      if (request === generation.current) { setReports(null); setError(errorMessage(err)); }
    } finally { if (request === generation.current) setBusy(false); }
  }, []);
  useEffect(() => {
    let active = true;
    void Promise.resolve().then(() => { if (active) void refresh(); });
    return () => { active = false; generation.current += 1; };
  }, [refresh]);

  return <div className={styles.workspace}>
    <section className="panel" aria-label="Report queue" aria-busy={busy}>
      <h2>Report queue</h2>
      <p className="support">Access is limited to reported objects. This does not permit browsing unrelated conversations or collections.</p>
      <button onClick={() => void refresh()} disabled={busy}>Refresh queue</button>
      {error && <p role="alert" className="notice danger">{error}</p>}
      {!reports && !error && <p role="status">Loading reports…</p>}
      {reports?.length === 0 && <p>No reports.</p>}
      <ul className={styles.list}>{reports?.map(report => (
        <li key={report.report_id}><button type="button" aria-current={report.report_id === reportId ? "true" : undefined} onClick={() => setReportId(report.report_id)}>
          {report.target_kind} · {report.status}<span className="support">{report.report_id}</span>
        </button></li>
      ))}</ul>
    </section>
    {reports && reportId && reports.some(report => report.report_id === reportId)
      ? <ReportPanel key={reportId} reportId={reportId} onUpdated={refresh} />
      : <section className="panel"><h2>Report detail</h2><p>Select a report to review its scoped evidence.</p></section>}
  </div>;
}

function ReportPanel({ reportId, onUpdated }: { reportId: string; onUpdated: () => Promise<void> }) {
  const [detail, setDetail] = useState<ReportDetail | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [feedback, setFeedback] = useState("");
  const [reason, setReason] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const attempt = useRef<PendingAttempt | null>(null);
  const inFlight = useRef(false);
  const generation = useRef(0);
  const load = useCallback(async () => {
    const request = ++generation.current;
    setBusy(true); setError("");
    try {
      const data = await readSocial(`/api/reports?report_id=${encodeURIComponent(reportId)}`, ReportDetailSchema);
      if (data.report.report_id !== reportId || data.target.target_kind !== data.report.target_kind) throw new SocialRequestError("UNAVAILABLE");
      const targetId = data.target.target_kind === "LISTING" ? data.target.listing_id : data.target.target_kind === "MESSAGE" ? data.target.message_id : data.target.seller_id;
      if (targetId !== data.report.target_id || data.actions.some(item => item.report_id !== data.report.report_id)) throw new SocialRequestError("UNAVAILABLE");
      if (request === generation.current) setDetail(data);
    } catch (err) {
      if (request === generation.current) { setDetail(null); setError(errorMessage(err)); }
    } finally { if (request === generation.current) setBusy(false); }
  }, [reportId]);
  useEffect(() => {
    let active = true;
    void Promise.resolve().then(() => { if (active) void load(); });
    return () => { active = false; generation.current += 1; };
  }, [load]);

  const action = detail?.report.status === "OPEN"
    ? detail.report.target_kind === "LISTING" ? "HIDE_LISTING"
      : detail.report.target_kind === "USER" ? "DISABLE_USER" : null
    : null;

  function moderate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!action || !confirmed || !reason.trim() || busy || inFlight.current) return;
    inFlight.current = true; setBusy(true); setError(""); setFeedback("");
    const payload = { report_id: reportId, action, reason: reason.trim() };
    attempt.current = mutationAttempt(attempt.current, "moderation", payload);
    void (async () => {
      try {
        const input = ModerationActionRequestSchema.parse({ ...payload, idempotency_key: attempt.current!.key });
        const result = await writeSocial("/api/moderation/act", input, ModerationActionSchema);
        if (result.report_id !== reportId || result.action !== action) throw new SocialRequestError("UNAVAILABLE");
        attempt.current = null; setReason(""); setConfirmed(false);
        setFeedback("Action recorded.");
        await load(); await onUpdated();
      } catch (err) {
        // Retain delivery key so explicit identical retry can recover a receipt.
        setError(errorMessage(err));
      } finally { setBusy(false); inFlight.current = false; }
    })();
  }

  return <section className="panel" aria-busy={busy}>
    <h2>Report detail</h2>
    <button type="button" disabled={busy} onClick={() => void load()}>Refresh report</button>
    {error && <p role="alert" className="notice danger">{error}</p>}
    {feedback && <p role="status" className="notice">{feedback}</p>}
    {!detail && !error && <p role="status">Loading report…</p>}
    {detail && <>
      <p>{detail.report.target_kind} · {detail.report.status}</p>
      <h3>Reported reason</h3><p className={styles.sensitive}>{detail.report.reason}</p>
      <h3>Reported object</h3>
      {detail.target.target_kind === "MESSAGE" ? <>
        <p className={styles.sensitive}>{detail.target.body ?? "Conversation event; no text available."}</p>
        <p className="support">{detail.target.created_at} · Message ID {detail.target.message_id}</p>
      </> : detail.target.target_kind === "LISTING" ? <>
        <p>{detail.target.condition} · {detail.target.quantity} copies · {formatCents(detail.target.unit_price_cents)} USD per card</p>
        <p className="support">Listing ID {detail.target.listing_id} · {detail.target.status} · Variant {detail.target.variant_id}</p>
        {!!detail.target.photos.length && <ul>{detail.target.photos.map(photo => (
          // A bounded report projection returns only same-origin opaque photos.
          // Link rather than automatically fetch possibly sensitive content.
          <li key={photo.photo_id}>{/^\/api\/photos\/[0-9a-f-]{36}$/.test(photo.image_url) ? <a href={photo.image_url}>View reported photo {photo.position + 1}</a> : "Photo unavailable"}</li>
        ))}</ul>}
      </> : <>
        <p>{detail.target.display_name} · {detail.target.verified ? "Verified" : "Unverified"}</p>
        <p className="support">User ID {detail.target.seller_id} · {detail.target.completed_review_count} reviews · {detail.target.reference_count} references</p>
      </>}
      <h3>Action history</h3>
      {detail.actions.length === 0 ? <p>No recorded actions.</p> : <ul>{detail.actions.map(item => <li key={item.action_id}>
        <strong>{item.action}</strong> · {item.created_at}<p className={styles.sensitive}>{item.reason}</p>
      </li>)}</ul>}
      {action ? <form onSubmit={moderate}>
        <h3>{action === "HIDE_LISTING" ? "Hide reported listing" : "Disable reported user"}</h3>
        <p className="notice warning">{action === "HIDE_LISTING" ? "This action closes the reported listing." : "This action disables the reported account and revokes its sessions."}</p>
        <div className="field"><label htmlFor="moderation-reason">Action reason</label><textarea id="moderation-reason" value={reason} onChange={event => setReason(event.target.value)} disabled={busy} required maxLength={4000} /></div>
        <label className={styles.checkbox}><input type="checkbox" checked={confirmed} disabled={busy} onChange={event => setConfirmed(event.target.checked)} />I confirm this action on the reported object.</label>
        <button type="submit" className="primary" disabled={busy || !reason.trim() || !confirmed}>{action === "HIDE_LISTING" ? "Hide listing" : "Disable user"}</button>
      </form> : detail.report.status === "OPEN" && <p className="notice">This message report is available for review. The current API does not provide a moderation action for message reports.</p>}
    </>}
  </section>;
}
