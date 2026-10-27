import "server-only";
import { AnalysisRequestSchema, type AnalysisResponse, type AnalysisResult } from "../../contracts/catalogue";
const disclaimer = "Simulated AI analysis — demo fixture, not live-generated.";
const authored = Object.freeze({
  "demo-mtg:1": { game: "MTG", text: "Authored demo: compare resource cost with the timing of a defensive play. This is not live gameplay advice." },
  "demo-pokemon:1": { game: "POKEMON", text: "Authored demo: compare setup requirements with the role of a basic unit." },
  "demo-ga:1": { game: "GA", text: "Authored demo: consider level and resource sequencing." },
  "demo-riftbound:1": { game: "RIFTBOUND", text: "Authored demo: consider domain requirements before resource commitment." },
  "demo-lorcana:1": { game: "LORCANA", text: "Authored demo: compare ink flexibility and resource timing." },
});
export type SimulationScenario = "success" | "timeout" | "rate-limit" | "invalid-output" | "unavailable";
// No SDK, credential parsing, fetch, URL or prompt seam exists. Names are not
// interpolated into authored output. Text is plain text (never HTML/markdown).
export class SimulatedAnalysis {
  private readonly enabled: boolean;
  private readonly cache = new Map<string, AnalysisResult>();
  constructor(config: Readonly<Record<string, string | undefined>>) { this.enabled = config.AI_MODE === "simulation"; }
  read(raw: unknown, scenario: SimulationScenario = "success"): AnalysisResponse {
    const input = AnalysisRequestSchema.parse(raw);
    const key = `${input.fixture_id}:${input.revision}`;
    const previous = this.cache.get(key) ?? null;
    const base = { mode: "simulated" as const, disclaimer, result: null, previous_success: previous, error: null };
    if (!this.enabled) return { ...base, state: "off", label: "Simulated analysis disabled", previous_success: null };
    const fixture = authored[key as keyof typeof authored];
    if (!fixture || fixture.game !== input.game || scenario === "unavailable") return { ...base, state: "unavailable", label: "Simulated fixture unavailable", error: "UNAVAILABLE" };
    if (scenario !== "success") return { ...base, state: "failure", label: "Simulated failure — retry demo", error: `SIMULATED_${scenario.toUpperCase().replaceAll("-", "_")}` };
    const result: AnalysisResult = previous ?? Object.freeze({ fixture_id: input.fixture_id, revision: input.revision, simulated_at: "2026-01-01T00:00:00Z", text: fixture.text });
    this.cache.set(key, result);
    return { ...base, state: previous ? "cached" : "success", label: previous ? "Simulated cached result" : "Simulated authored result", result, previous_success: null };
  }
}
