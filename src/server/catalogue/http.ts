import "server-only";
import { z, ZodError } from "zod";
import { CatalogueQuerySchema } from "../../contracts/catalogue";
import type { CatalogueReader } from "./service";
import { CatalogueGameScopeSchema } from "./query";
export type CatalogueAction = "BROWSE" | "DETAIL" | "HISTORY" | "MOVERS" | "SET" | "SETS";
export const publicResponse = (status: number, body: unknown) => Response.json(body, { status, headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "X-Robots-Tag": "noindex, nofollow" } });
export async function handleCatalogueRequest(request: Request, action: CatalogueAction, resolve: () => CatalogueReader): Promise<Response> {
  const fail = (status: number, code: string) => publicResponse(status, { ok: false, error: { code } });
  try {
    if (request.method !== "GET") return fail(405, "METHOD_NOT_ALLOWED");
    const url = new URL(request.url);
    const keys = [...url.searchParams.keys()];
    if (new Set(keys).size !== keys.length) return fail(422, "VALIDATION");
    const params = Object.fromEntries(url.searchParams);
    let data: unknown;
    // Validate before resolving any database connection.
    if (action === "BROWSE") {
      const query = CatalogueQuerySchema.parse(params); data = await resolve().browse(query);
    } else if (action === "MOVERS") {
      const range = z.strictObject({ from: z.iso.datetime(), to: z.iso.datetime(), game: CatalogueGameScopeSchema.default("ALL") }).parse(params);
      if (Date.parse(range.to) <= Date.parse(range.from)) return fail(422, "VALIDATION");
      data = await resolve().movers(range.from, range.to, range.game);
    } else if (action === "HISTORY") {
      const range = z.strictObject({ from: z.iso.datetime(), to: z.iso.datetime() }).parse(params);
      const id = url.pathname.split("/").at(-2)!; data = await resolve().history(id, range.from.slice(0, 10), range.to.slice(0, 10));
    } else if (action === "SETS") {
      const options = z.strictObject({ game: CatalogueGameScopeSchema.default("ALL") }).parse(params);
      data = await resolve().sets(options.game);
    } else if (action === "SET") {
      const options = z.strictObject({ mode: z.enum(["PRINTINGS", "ALL_FINISHES"]).default("PRINTINGS"), include_promos: z.enum(["true", "false"]).default("false") }).parse(params);
      data = await resolve().set(decodeURIComponent(url.pathname.split("/").at(-1)!), { mode: options.mode, include_promos: options.include_promos === "true" });
    } else {
      if (keys.length) return fail(422, "VALIDATION");
      data = await resolve().detail(url.pathname.split("/").at(-1)!);
    }
    return publicResponse(200, { ok: true, data });
  } catch (error) {
    if (error instanceof ZodError || error instanceof URIError || (error instanceof Error && error.message === "VALIDATION")) return fail(422, "VALIDATION");
    return error instanceof Error && error.message === "NOT_FOUND" ? fail(404, "NOT_FOUND") : fail(503, "UNAVAILABLE");
  }
}
