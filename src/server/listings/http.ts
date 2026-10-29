import "server-only";
import { ZodError } from "zod";
import { IdSchema } from "../../contracts/common";
import {
  BulkCommitRequestSchema, BulkPreviewRequestSchema, BulkStatusRequestSchema,
  ListingCloseRequestSchema, ListingCreateRequestSchema, ListingEditRequestSchema,
} from "../../contracts/listings";
import type { ListingsService } from "./service";
import { AuthorizationError } from "../auth/authorize";

export type ListingsAction = "LIST" | "READ" | "CREATE" | "EDIT" | "CLOSE" | "BULK_PREVIEW" | "BULK_COMMIT" | "BULK_STATUS";
export type ListingsHttpDependencies = { resolve: (request: Request) => Promise<ListingsService | null> };
const response = (status: number, body: unknown) => Response.json(body, { status, headers: { "Cache-Control": "private, no-store", Vary: "Cookie", "X-Content-Type-Options": "nosniff" } });
const failure = (status: number, code: string) => response(status, { ok: false, error: { code } });

function sameOrigin(request: Request): boolean {
  const origin = request.headers.get("origin");
  if (!origin || request.headers.get("sec-fetch-site") === "cross-site") return false;
  const url = new URL(request.url);
  // Next's production route URL can omit the listening port. Host is the
  // incoming HTTP authority (including that port), unlike the synthetic URL.
  // Do not trust forwarded-host/proto overrides or compare hostname alone.
  const host = request.headers.get("host");
  if (host !== null) {
    if (!host || /[\s\\/?#@,]/.test(host)) return false;
    try {
      return origin === new URL(`${url.protocol}//${host}`).origin;
    } catch { return false; }
  }
  return origin === url.origin;
}

// No raw exception, validation issue, token, cost or SQL is logged or serialized.
export async function handleListingsRequest(request: Request, action: ListingsAction, deps: ListingsHttpDependencies): Promise<Response> {
  try {
    if (request.method !== "GET") {
      if (!sameOrigin(request)) return failure(403, "FORBIDDEN");
    }
    const service = await deps.resolve(request);
    if (!service) return failure(401, "UNAUTHENTICATED");
    const url = new URL(request.url);
    let data: unknown;
    switch (action) {
      case "LIST": {
        if ([...url.searchParams.keys()].length) return failure(422, "VALIDATION");
        data = await service.readSeller();
        break;
      }
      case "READ": {
        const id = url.pathname.split("/").filter(Boolean).pop() ?? "";
        data = await service.readSeller(IdSchema.parse(id));
        break;
      }
      case "CREATE": case "EDIT": case "CLOSE":
      case "BULK_PREVIEW": case "BULK_COMMIT": case "BULK_STATUS": {
        if (request.headers.get("content-type")?.split(";")[0]?.trim() !== "application/json") return failure(422, "VALIDATION");
        const body: unknown = await request.json().catch(() => null);
        if (action === "CREATE") data = await service.create(ListingCreateRequestSchema.parse(body));
        else if (action === "EDIT") data = await service.edit(ListingEditRequestSchema.parse(body));
        else if (action === "CLOSE") data = await service.close(ListingCloseRequestSchema.parse(body));
        else if (action === "BULK_PREVIEW") data = await service.bulkPreview(BulkPreviewRequestSchema.parse(body));
        else if (action === "BULK_COMMIT") data = await service.bulkCommit(BulkCommitRequestSchema.parse(body));
        else data = await service.bulkStatus(BulkStatusRequestSchema.parse(body));
        break;
      }
      default: return failure(405, "VALIDATION");
    }
    return response(200, { ok: true, data });
  } catch (error) {
    if (error instanceof ZodError) return failure(422, "VALIDATION");
    const authorizationCode = error && typeof error === "object" && "code" in error ? (error as { code?: unknown }).code : undefined;
    if (authorizationCode === AuthorizationError.VERIFICATION_REQUIRED) return failure(403, "VERIFICATION_REQUIRED");
    const message = error && typeof error === "object" && "message" in error && typeof (error as { message?: unknown }).message === "string"
      ? (error as { message: string }).message
      : "";
    if (message === "FORBIDDEN") return failure(403, "FORBIDDEN");
    if (message === "VERIFICATION_REQUIRED") return failure(403, "VERIFICATION_REQUIRED");
    if (message === "NOT_FOUND") return failure(404, "NOT_FOUND");
    if (message === "VALIDATION") return failure(422, "VALIDATION");
    const conflicts = ["PREVIEW_STALE", "PREVIEW_EXPIRED", "IDEMPOTENCY_CONFLICT", "STOCK_PROTECTED", "RESERVED_COST_REVIEW_REQUIRED", "LOCK_PLAN_CHANGED"];
    if (conflicts.includes(message)) return failure(409, message);
    if (conflicts.some((code) => message.includes(code))) return failure(409, "CONFLICT");
    return failure(503, "UNAVAILABLE");
  }
}
