"use client";

import { useState } from "react";
import styles from "./insights.module.css";
import { analysisPost } from "../catalogue/http";
import type { AnalysisResponse } from "../../contracts/catalogue";

// Simulation-only AI interface. It sends only the allowlisted public fields
// (fixture identity + game + name), never holdings/cost/profile/chat data. All
// states remain labelled simulated; the persistent disclaimer and fixed fixture
// timestamp are always shown. Text renders as escaped React children (never
// executable HTML).
export function AnalysisPanel({ game, name }: { game: string; name: string }) {
  const [state, setState] = useState<{ phase: "idle" } | { phase: "loading" } | { phase: "done"; data: AnalysisResponse }>({ phase: "idle" });

  const fixtureId = `demo-${game.toLowerCase()}`;
  const request = () => analysisPost({ fixture_id: fixtureId, revision: "1", game, name });

  const run = async () => {
    setState({ phase: "loading" });
    try {
      setState({ phase: "done", data: await request() });
    } catch {
      setState({
        phase: "done",
        data: { mode: "simulated", disclaimer: "Simulated AI analysis — demo fixture, not live-generated.", state: "failure", label: "Simulated failure — retry demo", result: null, previous_success: null, error: "UNAVAILABLE" },
      });
    }
  };

  return (
    <section className={styles.section} aria-labelledby="analysis-heading">
      <h2 id="analysis-heading">Gameplay analysis</h2>
      <p className={styles.disclaimer}>Simulated AI analysis — demo fixture, not live-generated.</p>
      {state.phase === "idle" && (
        <div className="actions">
          <button type="button" className="button" onClick={() => void run()}>Run simulated analysis</button>
          <span className="support">No live AI is called; the response is an authored demo fixture.</span>
        </div>
      )}
      {state.phase === "loading" && <p role="status">Running simulated analysis…</p>}
      {state.phase === "done" && (
        <div className={styles.analysisResult} aria-live="polite">
          <p className={styles.analysisState}>{state.data.label}</p>
          {state.data.state === "failure" && (
            <p className="support">The simulated run failed{state.data.error ? ` (${state.data.error})` : ""}. No fabricated text is shown. Retry to run the demo again.</p>
          )}
          {state.data.result && (
            <>
              <p className={styles.analysisText}>{state.data.result.text}</p>
              <p className="support">Fixture timestamp: {state.data.result.simulated_at} (fixed demo value, not generation time).</p>
            </>
          )}
          {state.data.previous_success && (
            <p className="support">
              Previous dated success retained separately: {state.data.previous_success.text} (fixture {state.data.previous_success.simulated_at}).
            </p>
          )}
          {(state.data.state === "success" || state.data.state === "cached" || state.data.state === "failure") && (
            <div className="actions">
              <button type="button" className="button" onClick={() => void run()}>Run again</button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
