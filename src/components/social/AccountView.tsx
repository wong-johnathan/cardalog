"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { z } from "zod";
import { PreferencesSchema, PreferencesUpdateSchema, type Preferences, type AuthUser } from "../../contracts/auth";
import { GameSchema, type Game } from "../../contracts/common";
import { ACTIVE_GAME_CODES, GAME_LABELS } from "../../games";
import { useAuth } from "../shell/AppShell";
import { PrivateWorkspace } from "./PrivateWorkspace";
import { errorMessage, readSocial, writeSocial } from "./transport";
import styles from "./social.module.css";

export function AccountPageView() {
  return <PrivateWorkspace>{user => <AccountWorkspace user={user} />}</PrivateWorkspace>;
}

function AccountWorkspace({ user }: { user: AuthUser }) {
  const [preferences, setPreferences] = useState<Preferences | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [feedback, setFeedback] = useState("");
  const [exportGame, setExportGame] = useState<Game>("RIFTBOUND");
  const [deleteConfirmation, setDeleteConfirmation] = useState("");
  const [deletionRequested, setDeletionRequested] = useState(false);
  const inFlight = useRef(false);
  const generation = useRef(0);
  const { refresh } = useAuth();
  const router = useRouter();
  const [signedOut, setSignedOut] = useState(false);

  const load = useCallback(async () => {
    const request = ++generation.current;
    setBusy(true); setError(""); setFeedback("");
    try {
      const prefs = await readSocial("/api/account/preferences", PreferencesSchema);
      if (request === generation.current) {
        setPreferences(prefs);
        if (prefs.preferred_game !== null && prefs.preferred_game !== "GA") setExportGame(prefs.preferred_game);
      }
    } catch (err) {
      if (request === generation.current) { setPreferences(null); setError(errorMessage(err)); }
    } finally { if (request === generation.current) setBusy(false); }
  }, []);

  useEffect(() => {
    let active = true;
    void Promise.resolve().then(() => { if (active) void load(); });
    return () => { active = false; generation.current += 1; };
  }, [load]);

  async function act(perform: () => Promise<void>) {
    if (inFlight.current || busy || deletionRequested) return;
    inFlight.current = true; setBusy(true); setError(""); setFeedback("");
    try { await perform(); }
    catch (err) { setError(errorMessage(err)); }
    finally { inFlight.current = false; setBusy(false); }
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!preferences) return;
    void act(async () => {
      const update = PreferencesUpdateSchema.parse(preferences);
      const result = await writeSocial("/api/account/preferences", update, PreferencesSchema, { method: "PUT", csrf: true });
      setPreferences(result); setFeedback("Your preferences were saved.");
    });
  }

  function signOut() {
    void act(async () => {
      await writeSocial("/api/auth/logout", {}, z.strictObject({ signed_out: z.literal(true) }), { csrf: true });
      // Confirmed successful logout. Discard private UI immediately.
      setSignedOut(true);
      setPreferences(null);
      window.dispatchEvent(new Event("cardalog-auth-changed"));
      router.replace("/sign-in");
    });
  }

  function deleteAccount(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (deleteConfirmation !== "DELETE MY ACCOUNT") return;
    void act(async () => {
      await writeSocial("/api/account/deletion", {}, z.strictObject({ state: z.literal("REQUESTED") }), { csrf: true });
      setDeletionRequested(true);
      setPreferences(null);
      setDeleteConfirmation("");
      setFeedback("Your deletion request was accepted. This does not confirm that data cleanup has finished.");
      await refresh();
    });
  }

  if (signedOut) return <p role="status">You have been signed out. <Link href="/sign-in">Sign in again</Link>.</p>;
  return <div className={styles.stack} aria-busy={busy}>
    <section className="panel">
      <h2>{user.display_name}</h2>
      <p className="support">{user.email_verified ? "Verified email" : "Email not verified"} · {user.has_password ? "Password sign-in" : "No local password"}{user.google_linked ? " · Google linked" : ""}</p>
      <div className="actions">
        {!user.email_verified && <Link className="button" href="/verify-email">Verify email</Link>}
        {user.has_password && <Link className="button" href="/change-password">Change password</Link>}
        {user.operator && <Link className="button" href="/moderation">Operator reports</Link>}
        <button onClick={signOut} disabled={busy || deletionRequested}>Sign out</button>
      </div>
    </section>
    {error && <p className="notice danger" role="alert">{error}</p>}
    {feedback && <p className="notice" role="status">{feedback}</p>}
    {!deletionRequested && <>
      <section className="panel">
        <h2>Game and sharing preferences</h2>
        <p>Set a preferred game while keeping your account shared across all four workspaces. Sharing your account or collection is always optional.</p>
        {preferences ? <form onSubmit={save}>
          <div className="field">
            <label htmlFor="preferred-game">Preferred game</label>
            <select id="preferred-game" value={preferences.preferred_game ?? ""} disabled={busy} onChange={event => {
              const preferred_game = event.target.value === "" ? null : GameSchema.parse(event.target.value);
              setPreferences({ ...preferences, preferred_game });
            }}>
              <option value="">All games / no preference</option>
              {ACTIVE_GAME_CODES.map(game => <option value={game} key={game}>{GAME_LABELS[game]}</option>)}
              {preferences.preferred_game === "GA" && <option value="GA">Grand Archive (legacy preference)</option>}
            </select>
          </div>
          {!user.email_verified && <p className="notice warning">Verify your email before enabling public sharing.</p>}
          <label className={styles.checkbox}><input type="checkbox" checked={preferences.profile_public} disabled={busy || (!user.email_verified && !preferences.profile_public)} onChange={event => setPreferences({ ...preferences, profile_public: event.target.checked })} />Share my profile publicly</label>
          <label className={styles.checkbox}><input type="checkbox" checked={preferences.inventory_public} disabled={busy || (!user.email_verified && !preferences.inventory_public)} onChange={event => setPreferences({ ...preferences, inventory_public: event.target.checked })} />Share my inventory publicly</label>
          <p className="support">Shared inventory excludes acquisition costs, lots and financial history.</p>
          <div className="actions"><button type="submit" className="primary" disabled={busy || (!user.email_verified && (preferences.profile_public || preferences.inventory_public))}>Save preferences</button><button type="button" disabled={busy} onClick={() => void load()}>Reload saved preferences</button></div>
        </form> : <><p role="status">{busy ? "Loading preferences…" : "Preferences are unavailable."}</p><button type="button" disabled={busy} onClick={() => void load()}>Retry</button></>}
      </section>
      <section className="panel">
        <h2>Export your holdings</h2>
        <p>Downloads are limited to the supported holdings formats; private cost and history are not part of these exports.</p>
        <div className="actions"><a className="button" href="/api/export/csv">Download inventory CSV</a></div>
        <div className="field"><label htmlFor="export-game">Decklist game</label><select id="export-game" value={exportGame} onChange={event => setExportGame(GameSchema.parse(event.target.value))}>
          {ACTIVE_GAME_CODES.map(game => <option value={game} key={game}>{GAME_LABELS[game]}</option>)}
        </select></div>
        <a className="button" href={`/api/export/decklist?game=${encodeURIComponent(exportGame)}&format=SIMPLE`}>Download simple decklist JSON</a>
        <p className="support">The decklist export includes omissions. It is not a deck-legality validator.</p>
      </section>
      <section className="panel">
        <h2>Account deletion</h2>
        <p className="notice warning">Requesting deletion may disable your account and begin privacy cleanup. This deployment does not certify production data-removal readiness. An accepted request is not proof of completed erasure.</p>
        <form onSubmit={deleteAccount}>
          <div className="field">
            <label htmlFor="delete-confirmation">Type DELETE MY ACCOUNT to confirm the request</label>
            <input id="delete-confirmation" value={deleteConfirmation} onChange={event => setDeleteConfirmation(event.target.value)} disabled={busy} autoComplete="off" />
          </div>
          <button type="submit" disabled={busy || deleteConfirmation !== "DELETE MY ACCOUNT"}>Request account deletion</button>
        </form>
      </section>
    </>}
  </div>;
}
