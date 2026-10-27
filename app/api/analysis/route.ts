import { SimulatedAnalysis } from "../../../src/server/ai/simulation";
import { handleAnalysisRequest } from "../../../src/server/ai/http";
// Mode resolved for each request: switching off cannot reuse a prior enabled service.
let service: SimulatedAnalysis | undefined;
export function POST(request: Request) {
  if (process.env.AI_MODE !== "simulation") return handleAnalysisRequest(request, new SimulatedAnalysis({ AI_MODE: "off" }));
  service ??= new SimulatedAnalysis({ AI_MODE: "simulation" });
  return handleAnalysisRequest(request, service);
}
