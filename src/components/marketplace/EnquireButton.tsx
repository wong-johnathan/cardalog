"use client";

import { useState } from "react";
import Link from "next/link";
import { ThreadSchema } from "../../contracts/social";
import { useAuth } from "../shell/AppShell";
import { apiSend, idempotencyKey } from "../collection/http";

export function EnquireButton({ listingId, sellerId, game }: { listingId: string; sellerId: string; game: string }) {
  const { status, unavailable } = useAuth();
  if (unavailable || !status) return <p className="support">Checking access…</p>;
  if (!status.authenticated) return <Link className="button" href={`/sign-in?returnTo=${encodeURIComponent(`/marketplace?game=${game}`)}`}>Sign in to enquire</Link>;
  if (status.user.id === sellerId) return <Link className="button" href={`/marketplace/sell?game=${game}`}>Manage your listing</Link>;
  return <EnquiryAction key={status.user.id} listingId={listingId}/>;
}

function EnquiryAction({ listingId }: { listingId: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [conversation, setConversation] = useState<string | null>(null);
  if (conversation) return <Link className="button primary" href={`/messages?conversation_id=${encodeURIComponent(conversation)}`}>Open conversation</Link>;
  async function enquire() {
    setBusy(true); setError(false);
    try {
      const thread = ThreadSchema.parse(await apiSend("/api/messages/enquire", { listing_id: listingId, idempotency_key: idempotencyKey() }));
      setConversation(thread.conversation_id);
    } catch { setError(true); }
    finally { setBusy(false); }
  }
  return <><button type="button" className="button primary" disabled={busy} onClick={() => void enquire()}>{busy ? "Opening conversation…" : "Enquire"}</button>{error && <p role="alert">Could not open the conversation. Please check your messages or refresh before retrying.</p>}</>;
}
