import "server-only";
import { ZodError } from "zod";
import { EnquireRequestSchema, MarkReadRequestSchema, SendMessageRequestSchema } from "../../contracts/social";
import { IdSchema } from "../../contracts/common";
import type { MessagesService } from "./service";

export type MessagesAction = "ENQUIRE" | "SEND" | "READ" | "THREADS" | "THREAD";

export type MessagesHttpDependencies = { resolve: (request: Request) => Promise<MessagesService | null> };
const response = (status: number, body: unknown) => Response.json(body, { status, headers: { "Cache-Control": "private, no-store", Vary: "Cookie", "X-Content-Type-Options": "nosniff" } });
const failure = (status: number, code: string) => response(status, { ok: false, error: { code } });

// Only the guard's explicit domain denial, never a generic permission outage
// or arbitrary SQL/error text, becomes a client authorization response.
function guardDenial(error: unknown): "FORBIDDEN" | "NOT_FOUND" | undefined {
  if (!error || typeof error !== "object") return;
  const e = error as { meta?: { code?: string; message?: string; driverAdapterError?: { cause?: { originalCode?: string; originalMessage?: string } } } };
  const cause = e.meta?.driverAdapterError?.cause;
  const code = e.meta?.code ?? cause?.originalCode;
  const message = e.meta?.message ?? cause?.originalMessage;
  return code === "42501" && (message === "FORBIDDEN" || message === "NOT_FOUND") ? message : undefined;
}

export async function handleMessagesRequest(request: Request, action: MessagesAction, deps: MessagesHttpDependencies): Promise<Response> {
  try {
    const origin = request.headers.get("origin");
    if (request.method !== "GET" && (!origin || origin !== new URL(request.url).origin || request.headers.get("sec-fetch-site") === "cross-site")) return failure(403, "FORBIDDEN");
    const service = await deps.resolve(request);
    if (!service) return failure(401, "UNAUTHENTICATED");
    if (action === "THREADS") return response(200, { ok: true, data: await service.listThreads() });
    if (action === "THREAD") {
      const url = new URL(request.url);
      const conversationId = IdSchema.parse(url.searchParams.get("conversation_id"));
      const data = await service.readThread(conversationId).catch(() => null);
      if (!data) return failure(404, "NOT_FOUND");
      return response(200, { ok: true, data });
    }
    if (request.headers.get("content-type")?.split(";")[0]?.trim() !== "application/json") return failure(422, "VALIDATION");
    const body: unknown = await request.json().catch(() => null);
    let result: Awaited<ReturnType<MessagesService["enquire"]>>;
    switch (action) {
      case "ENQUIRE": result = await service.enquire(EnquireRequestSchema.parse(body)); break;
      case "SEND": result = await service.send(SendMessageRequestSchema.parse(body)); break;
      case "READ": result = await service.read(MarkReadRequestSchema.parse(body)); break;
      default: return failure(422, "VALIDATION");
    }
    return response(200, { ok: true, data: result.current });
  } catch (error) {
    if (error instanceof ZodError) return failure(422, "VALIDATION");
    const message = error instanceof Error ? error.message : "";
    const denial = guardDenial(error);
    if (message === "FORBIDDEN" || denial === "FORBIDDEN") return failure(403, "FORBIDDEN");
    if (denial === "NOT_FOUND") return failure(404, "NOT_FOUND");
    if (message === "NOT_FOUND") return failure(404, "NOT_FOUND");
    if (message === "VALIDATION") return failure(422, "VALIDATION");
    if (message === "IDEMPOTENCY_CONFLICT") return failure(409, "IDEMPOTENCY_CONFLICT");
    return failure(503, "UNAVAILABLE");
  }
}
