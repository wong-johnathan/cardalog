"use client";

// Thin client transport for the delivered public catalogue/insights reads and
// the simulation-only analysis POST. It never implements read truth: it only
// serializes the published contract DTOs and parses the shared {ok,data} /
// {ok:false,error} envelope. The read model remains server-authoritative.

import type { AnalysisResponse } from "../../contracts/catalogue";

export class ApiError extends Error {
  readonly code: string;
  constructor(code: string, message?: string) {
    super(message ?? code);
    this.name = "ApiError";
    this.code = code;
  }
}

async function parseEnvelope<T>(response: Response): Promise<T> {
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new ApiError("UNAVAILABLE");
  }
  const envelope = body as { ok?: unknown; data?: unknown; error?: { code?: unknown } };
  if (!response.ok || envelope.ok !== true) {
    const code = typeof envelope.error?.code === "string" ? envelope.error.code : "UNAVAILABLE";
    throw new ApiError(code);
  }
  return envelope.data as T;
}

export async function catalogueGet<T>(url: string): Promise<T> {
  const response = await fetch(url, {
    method: "GET",
    headers: { Accept: "application/json" },
    cache: "no-store",
    credentials: "same-origin",
  });
  return parseEnvelope<T>(response);
}

export async function analysisPost(body: unknown): Promise<AnalysisResponse> {
  const response = await fetch("/api/analysis", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    credentials: "same-origin",
    body: JSON.stringify(body),
  });
  return parseEnvelope<AnalysisResponse>(response);
}

// Latest-response-wins guard: a monotonically increasing token means only the
// most recently requested read may commit; an older response that resolves late
// is ignored rather than overwriting a newer view.
export class ResponseGate {
  private token = 0;
  next(): number {
    this.token += 1;
    return this.token;
  }
  current(): number {
    return this.token;
  }
}
