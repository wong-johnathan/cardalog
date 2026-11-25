import "server-only";
import { ZodError } from "zod";
import { PhotoAbandonRequestSchema, PhotoFinalizeRequestSchema, PhotoPresignRequestSchema, PhotoReconcileRequestSchema, PhotoSaveRequestSchema } from "../../contracts/listings";
import { IdSchema } from "../../contracts/common";
import type { PhotosService } from "./service";
import { AuthorizationError } from "../auth/authorize";
import { isSameOriginMutation } from "../http/same-origin";

export type PhotosAction = "PRESIGN" | "FINALIZE" | "SAVE" | "UPLOADS" | "RECONCILE" | "ABANDON";
export type PhotosHttpDependencies = { resolve: (request: Request) => Promise<PhotosService | null> };
const response = (status: number, body: unknown) => Response.json(body, { status, headers: { "Cache-Control": "private, no-store", Vary: "Cookie", "X-Content-Type-Options": "nosniff" } });
const failure = (status: number, code: string) => response(status, { ok: false, error: { code } });

export async function handlePhotosRequest(request: Request, action: PhotosAction, deps: PhotosHttpDependencies): Promise<Response> {
  try {
    if (request.method !== "GET") {
      if (!isSameOriginMutation(request)) return failure(403, "FORBIDDEN");
    }
    const service = await deps.resolve(request);
    if (!service) return failure(401, "UNAUTHENTICATED");
    if (request.method !== "GET" && request.headers.get("content-type")?.split(";")[0]?.trim() !== "application/json") return failure(422, "VALIDATION");
    const body: unknown = request.method === "GET" ? null : await request.json().catch(() => null);
    const listingId = action === "SAVE" || action === "UPLOADS"
      ? IdSchema.parse(new URL(request.url).pathname.split("/").filter(Boolean).at(-2) ?? "") : null;
    const data = action === "PRESIGN"
      ? await service.presign(PhotoPresignRequestSchema.parse(body))
      : action === "FINALIZE"
        ? await service.finalize(PhotoFinalizeRequestSchema.parse(body))
        : action === "SAVE"
          ? await service.save(listingId!, PhotoSaveRequestSchema.parse(body))
          : action === "RECONCILE"
            ? await service.reconcile(PhotoReconcileRequestSchema.parse(body))
            : action === "ABANDON"
              ? await service.abandon(PhotoAbandonRequestSchema.parse(body))
              : await service.reconcile({ listing_id: listingId!, photo_ids: [], mutation: null, probe_photo_id: null });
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
    const conflicts = ["PREVIEW_STALE", "PREVIEW_EXPIRED", "IDEMPOTENCY_CONFLICT", "PHOTO_ALREADY_FINALIZED", "PHOTO_COUNT", "PHOTO_SIZE", "PHOTO_MIME", "PHOTO_OVERWRITE", "PHOTO_CONDITION_FAILED", "PHOTO_PENDING", "PHOTO_SET_MISMATCH", "PHOTO_REMOVE_FAILED", "UPLOAD_MISSING"];
    if (conflicts.includes(message)) return failure(409, message);
    return failure(503, "UNAVAILABLE");
  }
}
