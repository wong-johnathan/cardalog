import "server-only";
import { ZodError } from "zod";
import { ExportQuerySchema } from "../../contracts/lifecycle";
import { SHARE_HEADERS } from "../sharing/projection";
import type { ExportService } from "./service";
export async function handleExportRequest(request: Request, kind: "csv" | "decklist", resolve: () => Promise<ExportService>): Promise<Response> {
  const fail = (status: number, code: string) => Response.json({ ok: false, error: { code } }, { status, headers: SHARE_HEADERS });
  try {
    if (request.method !== "GET") return fail(405, "METHOD_NOT_ALLOWED");
    const params = new URL(request.url).searchParams;
    if ([...params.keys()].some(key => params.getAll(key).length !== 1)) return fail(422, "VALIDATION");
    const query = ExportQuerySchema.parse(Object.fromEntries(params));
    if ((kind === "csv" && (query.game || query.format)) || (kind === "decklist" && (!query.game || query.format !== "SIMPLE"))) return fail(422, "VALIDATION");
    const service = await resolve();
    if (kind === "csv") return new Response(await service.csv(query.subject_id), { headers: {
      ...SHARE_HEADERS, "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": 'attachment; filename="inventory.csv"',
    } });
    // An explicit JSON download wraps plain-text decklist AND omissions so no
    // unsupported mapping is silently discarded or hidden in truncated headers.
    const result = await service.decklist(query.game!, query.subject_id);
    return Response.json({ game: query.game, format: "SIMPLE", ...result }, { headers: {
      ...SHARE_HEADERS, "Content-Disposition": 'attachment; filename="decklist.json"',
    } });
  } catch (error) {
    if (error instanceof ZodError) return fail(422, "VALIDATION");
    const code = error instanceof Error ? error.message : "";
    if (code === "FORBIDDEN") return fail(403, "FORBIDDEN");
    if (code === "NOT_FOUND") return fail(404, "NOT_FOUND");
    return fail(503, "UNAVAILABLE");
  }
}
