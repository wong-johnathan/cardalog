import "server-only";
import { ZodError } from "zod";
import { SimulatedAnalysis } from "./simulation";
import { publicResponse } from "../catalogue/http";
export async function handleAnalysisRequest(request: Request, service: SimulatedAnalysis) {
  const fail = (status: number, code: string) => publicResponse(status, { ok: false, error: { code } });
  try {
    if (request.method !== "POST") return fail(405, "METHOD_NOT_ALLOWED");
    if (request.headers.get("origin") !== new URL(request.url).origin || request.headers.get("sec-fetch-site") === "cross-site") return fail(403, "FORBIDDEN");
    if (new URL(request.url).search || request.headers.get("content-type")?.split(";")[0] !== "application/json") return fail(422, "VALIDATION");
    const body = await request.text(); if (new TextEncoder().encode(body).length > 4096) return fail(422, "VALIDATION");
    // No scenario/prompt/model/provider/endpoint option crosses this adapter.
    return publicResponse(200, { ok: true, data: service.read(JSON.parse(body)) });
  } catch (error) {
    return error instanceof ZodError || error instanceof SyntaxError ? fail(422, "VALIDATION") : fail(503, "UNAVAILABLE");
  }
}
