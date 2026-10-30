import "server-only";
import { ZodError } from "zod";
import {
  AdjustPreviewRequestSchema, AdjustRequestSchema, CancelRequestSchema,
  ConfirmRequestSchema, CostCorrectionPreviewRequestSchema, CostCorrectionRequestSchema,
  FinancialCorrectionRequestSchema, ReservePreviewRequestSchema, ReserveRequestSchema,
} from "../../contracts/deals";
import { IdSchema } from "../../contracts/common";
import type { DealsService } from "./service";

export type DealsAction =
  | "STATUS" | "RESERVE_PREVIEW" | "RESERVE"
  | "ADJUST_PREVIEW" | "ADJUST" | "CONFIRM" | "CANCEL"
  | "COST_PREVIEW" | "COST" | "COST_CORRECTION" | "FINANCIAL";

export type DealsHttpDependencies = { resolve: (request: Request) => Promise<DealsService | null> };
const response = (status: number, body: unknown) => Response.json(body, { status, headers: { "Cache-Control": "private, no-store", Vary: "Cookie", "X-Content-Type-Options": "nosniff" } });
const failure = (status: number, code: string) => response(status, { ok: false, error: { code } });

export async function handleDealsRequest(request: Request, action: DealsAction, deps: DealsHttpDependencies): Promise<Response> {
  try {
    const origin = request.headers.get("origin");
    if (request.method !== "GET" && (!origin || origin !== new URL(request.url).origin || request.headers.get("sec-fetch-site") === "cross-site")) return failure(403, "FORBIDDEN");
    const service = await deps.resolve(request);
    if (!service) return failure(401, "UNAUTHENTICATED");
    if (action === "STATUS") {
      const url = new URL(request.url);
      if ([...url.searchParams.keys()].some((k) => k !== "reservation_id") || url.searchParams.getAll("reservation_id").length !== 1) return failure(422, "VALIDATION");
      const reservationId = IdSchema.parse(url.searchParams.get("reservation_id"));
      // Buyer-safe by default; the seller path uses a distinct authorized read.
      const data = await service.statusBuyerDetail(reservationId).catch(() => null);
      if (!data) {
        const seller = await service.statusSellerDetail(reservationId).catch(() => null);
        if (!seller) return failure(404, "NOT_FOUND");
        return response(200, { ok: true, data: seller });
      }
      return response(200, { ok: true, data });
    }
    if (request.headers.get("content-type")?.split(";")[0]?.trim() !== "application/json") return failure(422, "VALIDATION");
    const body: unknown = await request.json().catch(() => null);
    let data: unknown;
    switch (action) {
      case "RESERVE_PREVIEW": data = await service.previewReserve(ReservePreviewRequestSchema.parse(body)); break;
      case "RESERVE": data = await service.reserve(ReserveRequestSchema.parse(body)); break;
      case "ADJUST_PREVIEW": data = await service.previewAdjust(AdjustPreviewRequestSchema.parse(body)); break;
      case "ADJUST": data = await service.adjust(AdjustRequestSchema.parse(body)); break;
      case "CONFIRM": data = await service.confirm(ConfirmRequestSchema.parse(body)); break;
      case "CANCEL": data = await service.cancel(CancelRequestSchema.parse(body)); break;
      case "COST_PREVIEW": data = await service.previewCostCorrection(CostCorrectionPreviewRequestSchema.parse(body)); break;
      case "COST": data = await service.costCorrection(CostCorrectionRequestSchema.parse(body)); break;
      case "COST_CORRECTION": {
        const provisional = body as { preview_token?: unknown } | null;
        data = provisional && "preview_token" in provisional
          ? await service.costCorrection(CostCorrectionRequestSchema.parse(body))
          : await service.previewCostCorrection(CostCorrectionPreviewRequestSchema.parse(body));
        break;
      }
      case "FINANCIAL": data = await service.financialCorrection(FinancialCorrectionRequestSchema.parse(body)); break;
      default: return failure(422, "VALIDATION");
    }
    return response(200, { ok: true, data });
  } catch (error) {
    if (error instanceof ZodError) return failure(422, "VALIDATION");
    const message = error instanceof Error ? error.message : "";
    if (message === "FORBIDDEN") return failure(403, "FORBIDDEN");
    if (message === "NOT_FOUND") return failure(404, "NOT_FOUND");
    if (message === "VALIDATION") return failure(422, "VALIDATION");
    const conflicts = ["PREVIEW_STALE", "PREVIEW_EXPIRED", "IDEMPOTENCY_CONFLICT", "STOCK_PROTECTED", "DEAL_CHANGED", "RESERVED_COST_REVIEW_REQUIRED"];
    if (conflicts.includes(message)) return failure(409, message);
    if (conflicts.some((code) => message.includes(code))) return failure(409, "CONFLICT");
    if (message.includes("QUANTITY_LIMIT")) return failure(422, "VALIDATION");
    return failure(503, "UNAVAILABLE");
  }
}
