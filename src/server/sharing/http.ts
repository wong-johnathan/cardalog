import "server-only";
import { z, ZodError } from "zod";
import { IdSchema } from "../../contracts/common";
import type { SharingReader } from "./service";
import { SHARE_HEADERS } from "./projection";
import type { AuthService } from "../auth/service";
import { handlePreferencesUpdate } from "../auth/http";
import { CSRF_HEADER_NAME } from "../auth/csrf";
const querySchema = z.strictObject({ subject_id: IdSchema, surface: z.enum(["profile", "inventory"]) });
export async function handleSharingUpdate(request: Request, service: AuthService): Promise<Response> {
  try {
    const url = new URL(request.url);
    const host = request.headers.get("host");
    // Same incoming-authority handling as the accepted B5 adapter. Never trust
    // forwarded-host/proto; malformed authority remains denied by auth's guard.
    let ownOrigin: string | null = url.origin;
    if (host !== null) {
      ownOrigin = !host || /[\s\\/?#@,]/.test(host) ? null : new URL(`${url.protocol}//${host}`).origin;
    }
    const result = await handlePreferencesUpdate({ service, ownOrigin,
      cookieHeader: request.headers.get("cookie"), origin: request.headers.get("origin"),
      secFetchSite: request.headers.get("sec-fetch-site"), contentType: request.headers.get("content-type"),
      csrfHeader: request.headers.get(CSRF_HEADER_NAME),
    }, await request.json().catch(() => null));
    return Response.json(result.body, { status: result.status, headers: { ...result.headers, ...SHARE_HEADERS } });
  } catch {
    return Response.json({ ok: false, error: { code: "UNAVAILABLE" } }, { status: 503, headers: SHARE_HEADERS });
  }
}
export async function handleSharingRead(request: Request, resolve: () => SharingReader): Promise<Response> {
  const reply = (status: number, body: unknown) => Response.json(body, { status, headers: SHARE_HEADERS });
  try {
    if (request.method !== "GET") return reply(405, { ok: false, error: { code: "METHOD_NOT_ALLOWED" } });
    const params = new URL(request.url).searchParams;
    if ([...params.keys()].some(key => params.getAll(key).length !== 1)) throw new Error("VALIDATION");
    const query = querySchema.parse(Object.fromEntries(params));
    const reader = resolve();
    const data = query.surface === "profile" ? await reader.profile(query.subject_id) : await reader.inventory(query.subject_id);
    return reply(200, { ok: true, data });
  } catch (error) {
    const code = error instanceof ZodError || (error instanceof Error && error.message === "VALIDATION") ? "VALIDATION"
      : error instanceof Error && error.message === "NOT_FOUND" ? "NOT_FOUND" : "UNAVAILABLE";
    return reply(code === "VALIDATION" ? 422 : code === "NOT_FOUND" ? 404 : 503, { ok: false, error: { code } });
  }
}
