"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import Link from "next/link";
import type { AuthUser } from "../../contracts/auth";
import { SendMessageRequestSchema, MarkReadRequestSchema, ReportRequestSchema, ReportSchema } from "../../contracts/social";
import { PrivateWorkspace } from "./PrivateWorkspace";
import { belongsToActor, latestReadableMessage, ThreadListSchema, ThreadViewSchema, type ThreadSummaryView, type ThreadView } from "./models";
import { errorMessage, mutationAttempt, readSocial, SocialRequestError, writeSocial, type PendingAttempt } from "./transport";
import styles from "./social.module.css";

export function MessagesPageView({ initialConversation }: { initialConversation: string | null }) {
  return <PrivateWorkspace>{user => <MessagesWorkspace user={user} initialConversation={initialConversation} />}</PrivateWorkspace>;
}

function MessagesWorkspace({ user, initialConversation }: { user: AuthUser; initialConversation: string | null }) {
  const [threads, setThreads] = useState<ThreadSummaryView[] | null>(null);
  const [selected, setSelected] = useState<string | null>(initialConversation);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const generation = useRef(0);
  const load = useCallback(async () => {
    const request = ++generation.current;
    setBusy(true); setError("");
    try {
      const items = await readSocial("/api/messages/threads", ThreadListSchema);
      if (items.some(item => !belongsToActor(item, user.id))) throw new SocialRequestError("FORBIDDEN");
      if (request === generation.current) {
        setThreads(items);
        setSelected(current => current && items.some(thread => thread.conversation_id === current) ? current : null);
      }
    } catch (err) {
      if (request === generation.current) { setThreads(null); setError(errorMessage(err)); }
    } finally { if (request === generation.current) setBusy(false); }
  }, [user.id]);
  useEffect(() => {
    let active = true;
    void Promise.resolve().then(() => { if (active) void load(); });
    return () => { active = false; generation.current += 1; };
  }, [load]);
  return (
    <div className={styles.workspace}>
      <section className="panel" aria-label="Conversations" aria-busy={busy}>
        <h2>Conversations</h2>
        <p className="support">Messages are private to participants, across your games.</p>
        <button className="button" disabled={busy} onClick={() => void load()}>Refresh conversations</button>
        {error && <p className="notice danger" role="alert">{error}</p>}
        {!threads && !error && <p role="status" className="support">Loading conversations…</p>}
        {threads && threads.length === 0 && <p className="support">No conversations yet. Enquire about a marketplace listing to start one.</p>}
        <ul className={styles.list}>{threads?.map(thread => (
          <li key={thread.conversation_id}>
            <button aria-current={selected === thread.conversation_id ? "true" : undefined} onClick={() => setSelected(thread.conversation_id)}>
              {"state" in thread ? "Deleted counterparty · archived" : thread.buyer_id === user.id ? "Buying · listing enquiry" : "Selling · listing enquiry"}
              <span className="support">{thread.last_message_at ?? "No messages"} · {thread.unread_count} unread</span>
              <span className="support">{thread.conversation_id}</span>
            </button>
          </li>
        ))}</ul>
      </section>
      {threads && selected && threads.some(thread => thread.conversation_id === selected)
        ? <ThreadPanel key={selected} conversationId={selected} user={user} onUpdated={load} />
        : <section className="panel"><p>Select a conversation to view messages.</p><Link href="/marketplace">Browse the marketplace</Link></section>}
    </div>
  );
}

function ThreadPanel({ conversationId, user, onUpdated }: { conversationId: string; user: AuthUser; onUpdated: () => Promise<void> }) {
  const [thread, setThread] = useState<ThreadView | null>(null);
  const [body, setBody] = useState("");
  const [reportId, setReportId] = useState<string | null>(null);
  const [reportReason, setReportReason] = useState("");
  const [feedback, setFeedback] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const generation = useRef(0);
  const inFlight = useRef(false);
  const attempts = useRef<Record<string, PendingAttempt>>({});
  const validateThread = useCallback((data: ThreadView) => {
    if (data.conversation_id !== conversationId || !belongsToActor(data, user.id) ||
      data.messages.some(message => message.conversation_id !== conversationId)) throw new SocialRequestError("NOT_FOUND");
    return data;
  }, [conversationId, user.id]);
  const refresh = useCallback(async () => {
    const request = ++generation.current;
    setBusy(true); setError("");
    try {
      const next = validateThread(await readSocial(`/api/messages/thread?conversation_id=${encodeURIComponent(conversationId)}`, ThreadViewSchema));
      if (generation.current === request) setThread(next);
    } catch (err) {
      if (generation.current === request) { setThread(null); setError(errorMessage(err)); }
    } finally { if (generation.current === request) setBusy(false); }
  }, [conversationId, validateThread]);
  useEffect(() => {
    let active = true;
    void Promise.resolve().then(() => { if (active) void refresh(); });
    return () => { active = false; generation.current += 1; };
  }, [refresh]);

  async function runMutation(action: string, perform: (key: string) => Promise<void>, payload: unknown) {
    if (inFlight.current || busy) return;
    inFlight.current = true; setBusy(true); setError(""); setFeedback("");
    const attempt = mutationAttempt(attempts.current[action] ?? null, action, payload);
    attempts.current[action] = attempt;
    try {
      await perform(attempt.key);
      delete attempts.current[action];
    } catch (err) { setError(errorMessage(err)); }
    finally { inFlight.current = false; setBusy(false); }
  }
  function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!thread || "state" in thread || !body.trim()) return;
    const payload = { conversation_id: conversationId, body: body.trim() };
    void runMutation("send", async key => {
      const input = SendMessageRequestSchema.parse({ ...payload, idempotency_key: key });
      setThread(validateThread(await writeSocial("/api/messages/send", input, ThreadViewSchema)));
      setBody(""); setFeedback("Message sent.");
      await onUpdated();
    }, payload);
  }
  function markRead() {
    if (!thread) return;
    const messageId = latestReadableMessage(thread, user.id);
    if (!messageId) return;
    const payload = { conversation_id: conversationId, last_read_message_id: messageId };
    void runMutation("read", async key => {
      const input = MarkReadRequestSchema.parse({ ...payload, idempotency_key: key });
      setThread(validateThread(await writeSocial("/api/messages/read", input, ThreadViewSchema)));
      setFeedback("Read status updated."); await onUpdated();
    }, payload);
  }
  function report(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!reportId || !thread || "state" in thread || !thread.messages.some(message => message.message_id === reportId && message.kind === "TEXT" && message.sender_id !== user.id)) return;
    const payload = { target_kind: "MESSAGE" as const, target_id: reportId, reason: reportReason.trim() };
    void runMutation("report", async key => {
      const input = ReportRequestSchema.parse({ ...payload, idempotency_key: key });
      await writeSocial("/api/reports", input, ReportSchema);
      setReportId(null); setReportReason(""); setFeedback("Report submitted for operator review.");
    }, payload);
  }
  return <section className="panel" aria-label="Conversation" aria-busy={busy}>
    <h2>Conversation</h2>
    {error && <p role="alert" className="notice danger">{error}</p>}
    {feedback && <p role="status" className="notice">{feedback}</p>}
    <div className="actions"><button type="button" disabled={busy} onClick={() => void refresh()}>Refresh messages</button>
      {thread && <button type="button" disabled={busy || !latestReadableMessage(thread, user.id)} onClick={markRead}>Mark displayed messages as read</button>}</div>
    {!thread && !error && <p role="status">Loading messages…</p>}
    {thread && "state" in thread ? <>
      <p className="notice">The other account has been deleted. This is your detached conversation history; sending new messages is unavailable.</p>
      <ul className={styles.messages}>{thread.messages.map(message => <li className={styles.message} key={message.message_id} data-own={message.author_kind === "OWNER"}>
        <header><strong>{message.author_kind === "OWNER" ? "You" : "Deleted counterparty"}</strong><span className="support">{message.created_at}</span></header>
        <p>{message.body ?? (message.author_kind === "DELETED_COUNTERPARTY" ? "Content unavailable" : "Conversation event")}</p>
      </li>)}</ul>
    </> : thread && <>
      <p className="support">Listing: {thread.listing_id} · {thread.unread_count} unread</p>
      {thread.messages.length === 0 && <p>No messages yet.</p>}
      <ul className={styles.messages}>{thread.messages.map(message => <li className={styles.message} key={message.message_id} data-own={message.sender_id === user.id}>
        <header><strong>{message.kind === "SYSTEM" ? "Conversation event" : message.sender_id === user.id ? "You" : "Other participant"}</strong><span className="support">{message.created_at}</span></header>
        <p>{message.body ?? "Enquiry opened."}</p>
        {message.kind === "TEXT" && message.sender_id !== user.id && <button type="button" disabled={busy} onClick={() => { setReportId(message.message_id); setReportReason(""); }}>Report message</button>}
      </li>)}</ul>
      {reportId && <form className="panel" onSubmit={report}>
        <h3>Report this message</h3><p className="support">Only the selected message and your reason are sent for operator review.</p>
        <div className="field"><label htmlFor="report-reason">Reason</label><textarea id="report-reason" required maxLength={4000} value={reportReason} onChange={e => setReportReason(e.target.value)} disabled={busy} /></div>
        <div className="actions"><button type="submit" className="primary" disabled={busy || !reportReason.trim()}>Submit report</button><button type="button" disabled={busy} onClick={() => { setReportId(null); setReportReason(""); }}>Cancel</button></div>
      </form>}
      <form onSubmit={send}>
        <div className="field"><label htmlFor="message-text">Message</label><textarea id="message-text" value={body} onChange={event => setBody(event.target.value)} maxLength={4000} required disabled={busy} /></div>
        <button type="submit" className="primary" disabled={busy || !body.trim()}>Send message</button>
      </form>
    </>}
  </section>;
}
