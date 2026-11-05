import "server-only";
import { ZodError } from "zod";
import { ModerationActionRequestSchema, ReportRequestSchema } from "../../contracts/social";
import { IdSchema } from "../../contracts/common";
import type { ModerationService } from "./service";

export type ModerationAction = "REPORT" | "REPORTS" | "ACT";

export type ModerationHttpDependencies = { resolve: (request: Request) => Promise<ModerationService | null> };
const response = (status: number, body: unknown) => Response.json(body, { status, headers: { "Cache-Control": "private, no-store", Vary: "Cookie", "X-Content-Type-Options": "nosniff" } });
const failure = (status: number, code: string) => response(status, { ok: false, error: { code } });

export async function handleModerationRequest(request: Request, action: ModerationAction, deps: ModerationHttpDependencies): Promise<Response> {
  try {
    const origin = request.headers.get("origin");
    if (request.method !== "GET" && (!origin || origin !== new URL(request.url).origin || request.headers.get("sec-fetch-site") === "cross-site")) return failure(403, "FORBIDDEN");
    const service = await deps.resolve(request);
    if (!service) return failure(401, "UNAUTHENTICATED");
    if (action === "REPORTS") {
      const params = new URL(request.url).searchParams;
      // Preserve the accepted B6 queue behavior for ignored expansion hints:
      // only report_id selects the new bounded detail projection.
      if (params.getAll("report_id").length > 1) return failure(422, "VALIDATION");
      const reportId = params.get("report_id");
      return response(200, { ok: true, data: reportId ? await service.listReports(IdSchema.parse(reportId)) : await service.listReports() });
    }
    if (request.headers.get("content-type")?.split(";")[0]?.trim() !== "application/json") return failure(422, "VALIDATION");
    const body: unknown = await request.json().catch(() => null);
    const result = action === "REPORT"
      ? await service.createReport(ReportRequestSchema.parse(body))
      : await service.act(ModerationActionRequestSchema.parse(body));
    return response(200, { ok: true, data: result.current });
  } catch (error) {
    if (error instanceof ZodError) return failure(422, "VALIDATION");
    const message = error instanceof Error ? error.message : "";
    if (message === "FORBIDDEN") return failure(403, "FORBIDDEN");
    if (message === "NOT_FOUND") return failure(404, "NOT_FOUND");
    if (message === "VALIDATION") return failure(422, "VALIDATION");
    if (message === "IDEMPOTENCY_CONFLICT") return failure(409, "IDEMPOTENCY_CONFLICT");
    return failure(503, "UNAVAILABLE");
  }
}
