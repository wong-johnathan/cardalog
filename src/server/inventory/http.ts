import "server-only";
import { ZodError } from "zod";
import { AddLotRequestSchema, KeepRequestSchema, InventoryPreviewRequestSchema, InventoryCommitRequestSchema, CorrectCostRequestSchema } from "../../contracts/inventory";
import { GameSchema, IdSchema, type Game } from "../../contracts/common";
import type { InventoryService } from "./service";
import { isSameOriginMutation } from "../http/same-origin";

export type InventoryAction = "READ" | "ADD" | "KEEP" | "PREVIEW" | "REMOVE" | "TRIM" | "RECLASSIFY" | "COST_PREVIEW" | "COST";
export type InventoryHttpDependencies = { resolve: (request: Request) => Promise<InventoryService | null> };
const response = (status: number, body: unknown) => Response.json(body, { status, headers: { "Cache-Control": "private, no-store", Vary: "Cookie", "X-Content-Type-Options": "nosniff" } });
const failure = (status: number, code: string) => response(status, { ok: false, error: { code } });

// Owner read scopes accept an omitted or explicit ALL value for backward
// compatibility; malformed, blank, duplicate or unknown values fail closed.
export function parseCollectionGame(query: URLSearchParams): Game | undefined {
  const games = query.getAll("game");
  if (games.length > 1) throw new Error("VALIDATION");
  return games.length === 0 || games[0] === "ALL" ? undefined : GameSchema.parse(games[0]);
}

// No raw exception, validation issue, token, cost or SQL is logged or serialized.
// This adapter is also used by direct-handler DB tests, not a second writer.
export async function handleInventoryRequest(request: Request, action: InventoryAction, deps: InventoryHttpDependencies): Promise<Response> {
  try {
    if (request.method !== "GET") {
      if (!isSameOriginMutation(request)) return failure(403, "FORBIDDEN");
    }
    const service = await deps.resolve(request);
    if (!service) return failure(401, "UNAUTHENTICATED");
    if (action === "READ") {
      const url = new URL(request.url);
      if ([...url.searchParams.keys()].some(k => k !== "variant_id" && k !== "game") || url.searchParams.getAll("variant_id").length !== 1) return failure(422, "VALIDATION");
      const game = parseCollectionGame(url.searchParams);
      return response(200, { ok: true, data: await service.read(IdSchema.parse(url.searchParams.get("variant_id")), game) });
    }
    // Writes remain scoped solely by the validated variant or signed preview
    // token, not a mutable page filter or query string.
    if ([...new URL(request.url).searchParams].length) return failure(422, "VALIDATION");
    if (request.headers.get("content-type")?.split(";")[0]?.trim() !== "application/json") return failure(422, "VALIDATION");
    const body: unknown = await request.json().catch(() => null);
    let data: unknown;
    switch (action) {
      case "ADD": data = await service.add(AddLotRequestSchema.parse(body)); break;
      case "KEEP": data = await service.keep(KeepRequestSchema.parse(body)); break;
      case "PREVIEW": data = await service.preview(InventoryPreviewRequestSchema.parse(body)); break;
      case "COST_PREVIEW": data = await service.previewCost(CorrectCostRequestSchema.omit({ preview_token: true, idempotency_key: true }).parse(body)); break;
      case "COST": data = await service.correct(CorrectCostRequestSchema.parse(body)); break;
      default: data = await service.commit(InventoryCommitRequestSchema.parse(body), action); break;
    }
    return response(200, { ok: true, data });
  } catch (error) {
    if (error instanceof ZodError) return failure(422, "VALIDATION");
    const message = error instanceof Error ? error.message : "";
    if (message === "FORBIDDEN") return failure(403, "FORBIDDEN");
    if (message === "NOT_FOUND") return failure(404, "NOT_FOUND");
    if (message === "VALIDATION") return failure(422, "VALIDATION");
    const conflicts = ["PREVIEW_STALE", "PREVIEW_EXPIRED", "IDEMPOTENCY_CONFLICT", "STOCK_PROTECTED", "RESERVED_COST_REVIEW_REQUIRED"];
    if (conflicts.includes(message)) return failure(409, message);
    // PostgreSQL/Prisma errors may include full financial SQL. Match only known
    // fixed domain markers and expose no underlying details, even to the owner.
    if (conflicts.some(code => message.includes(code))) return failure(409, "CONFLICT");
    if (message.includes("QUANTITY_LIMIT")) return failure(422, "VALIDATION");
    return failure(503, "UNAVAILABLE");
  }
}
