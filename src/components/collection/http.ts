"use client";

// Thin client transport for the delivered owner-private APIs. It never
// implements mutation truth: it only serializes the published contract DTOs
// and parses the shared {ok,data}/{ok:false,error} envelope. Authorization,
// receipts, idempotency and business once-only rules remain server-side.

export type ApiErrorCode =
  | "VALIDATION" | "UNAUTHENTICATED" | "FORBIDDEN" | "NOT_FOUND" | "CONFLICT"
  | "IDEMPOTENCY_CONFLICT" | "PREVIEW_STALE" | "DEAL_CHANGED"
  | "RESERVED_COST_REVIEW_REQUIRED" | "UNAVAILABLE" | "UNKNOWN_COMMIT";

export class ApiError extends Error {
  readonly code: ApiErrorCode;
  constructor(code: ApiErrorCode, requestId?: string) {
    super(requestId ? `${code} (request ${requestId})` : code);
    this.name = "ApiError";
    this.code = code;
  }
}

export function idempotencyKey(): string {
  // crypto.randomUUID is available in secure contexts and modern browsers; a
  // fresh key per submission lets the server deduplicate safe retries.
  return crypto.randomUUID();
}

const HEADERS = Object.freeze({
  "Content-Type": "application/json",
  Accept: "application/json",
});

function errorCode(raw: string): ApiErrorCode {
  const known: ApiErrorCode[] = [
    "VALIDATION", "UNAUTHENTICATED", "FORBIDDEN", "NOT_FOUND", "CONFLICT",
    "IDEMPOTENCY_CONFLICT", "PREVIEW_STALE", "DEAL_CHANGED",
    "RESERVED_COST_REVIEW_REQUIRED", "UNAVAILABLE", "UNKNOWN_COMMIT",
  ];
  return known.includes(raw as ApiErrorCode) ? (raw as ApiErrorCode) : "UNAVAILABLE";
}

async function parseEnvelope<T>(response: Response): Promise<T> {
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new ApiError("UNAVAILABLE");
  }
  const envelope = body as { ok?: unknown; data?: unknown; error?: { code?: unknown; request_id?: unknown } };
  if (!response.ok || envelope.ok !== true) {
    const code = typeof envelope.error?.code === "string" ? errorCode(envelope.error.code) : "UNAVAILABLE";
    throw new ApiError(code, typeof envelope.error?.request_id === "string" ? envelope.error.request_id : undefined);
  }
  return envelope.data as T;
}

export async function apiGet<T>(url: string): Promise<T> {
  const response = await fetch(url, { method: "GET", headers: { Accept: "application/json" }, cache: "no-store", credentials: "same-origin" });
  return parseEnvelope<T>(response);
}

export async function apiSend<T>(url: string, body: unknown, method: "POST" | "PUT" | "PATCH" = "POST"): Promise<T> {
  const response = await fetch(url, {
    method,
    headers: HEADERS,
    credentials: "same-origin",
    body: JSON.stringify(body),
  });
  return parseEnvelope<T>(response);
}

export function conflictMessage(code: ApiErrorCode): string {
  switch (code) {
    case "PREVIEW_STALE":
    case "PREVIEW_EXPIRED" as ApiErrorCode:
      return "This preview is no longer current. Your information changed or the preview expired. Review the latest state and try again.";
    case "DEAL_CHANGED":
      return "This deal changed since you last saw it. Review the latest status before acting again.";
    case "IDEMPOTENCY_CONFLICT":
      return "This action was already submitted with different details. Refresh and review before retrying.";
    case "RESERVED_COST_REVIEW_REQUIRED":
      return "This lot is committed to pending reservations. Correcting its cost requires reconciling those reservations.";
    case "UNKNOWN_COMMIT":
      return "The previous action was interrupted. Refresh to confirm whether it completed before retrying.";
    default:
      return "Your change was not applied. Refresh the latest state and try again.";
  }
}
