import "server-only";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../generated/prisma/client";
import { readSessionToken } from "../auth/cookie";
import { hashOpaqueToken } from "../auth/token";
import { PhotosService, PHOTO_MAX_BYTES, type FetchedObject } from "./service";
import { handlePhotosRequest, type PhotosAction } from "./http";
import { presignConditionalCopy, presignOperation, type PresignConfig } from "./s3";
import { handlePhotoRead } from "./read";

let runtime: { db: PrismaClient; key: Buffer; s3: PresignConfig } | undefined;
export function getRuntime() {
  if (runtime) return runtime;
  const url = process.env.DATABASE_URL;
  const secret = process.env.LISTINGS_PREVIEW_KEY;
  const endpoint = process.env.OBJECT_STORAGE_ENDPOINT;
  const region = process.env.OBJECT_STORAGE_REGION ?? "us-east-1";
  const bucket = process.env.OBJECT_STORAGE_BUCKET;
  const accessKeyId = process.env.OBJECT_STORAGE_ACCESS_KEY_ID;
  const secretAccessKey = process.env.OBJECT_STORAGE_SECRET_ACCESS_KEY;
  if (!url || !secret || !/^[0-9a-fA-F]{64}$/.test(secret)) throw new Error("LISTINGS_RUNTIME_REQUIRED");
  if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) throw new Error("OBJECT_STORAGE_REQUIRED");
  runtime = {
    db: new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) }),
    key: Buffer.from(secret, "hex"),
    s3: { endpoint, region, bucket, accessKeyId, secretAccessKey, ...(process.env.OBJECT_STORAGE_PUBLIC_ENDPOINT ? {publicEndpoint:process.env.OBJECT_STORAGE_PUBLIC_ENDPOINT} : {}) },
  };
  return runtime;
}

// Bounded streaming fetch: the object is read as a stream with a hard byte cap
// (never a fully-buffered unbounded arrayBuffer). Returns the bytes, the
// content-derived ETag (the storage-layer version binding), and the exact size.
export async function fetchObject(endpoint: string, bucket: string, key: string, cfg?: PresignConfig): Promise<FetchedObject | null> {
  const res = await fetch(cfg ? presignOperation(cfg,'GET',key) : `${endpoint.replace(/\/$/, "")}/${bucket}/${key}`, {signal:AbortSignal.timeout(10_000)});
  if (!res.ok) return null;
  const etag = res.headers.get("etag") ?? "";
  if (!res.body) {
    const bytes = new Uint8Array(await res.arrayBuffer());
    return { bytes, etag, size: bytes.byteLength };
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > PHOTO_MAX_BYTES) { await reader.cancel(); throw new Error("PHOTO_SIZE"); }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return { bytes, etag, size: total };
}

async function deleteObject(endpoint: string, bucket: string, key: string, cfg?: PresignConfig): Promise<void> {
  const res = await fetch(cfg ? presignOperation(cfg,'DELETE',key) : `${endpoint.replace(/\/$/, "")}/${bucket}/${key}`, { method: "DELETE",signal:AbortSignal.timeout(10_000) });
  if (!res.ok && res.status !== 404) throw new Error("DELETE_FAILED");
}

export async function probeObject(endpoint: string, bucket: string, key: string, cfg?: PresignConfig): Promise<"PRESENT_UNVERIFIED" | "MISSING" | "UNKNOWN"> {
  try {
    const res = await fetch(cfg ? presignOperation(cfg,'HEAD',key) : `${endpoint.replace(/\/$/, "")}/${bucket}/${key}`, { method: "HEAD", signal: AbortSignal.timeout(3_000) });
    if (res.ok) return "PRESENT_UNVERIFIED";
    return res.status === 404 ? "MISSING" : "UNKNOWN";
  } catch { return "UNKNOWN"; }
}

async function promoteObject(cfg: PresignConfig, sourceKey: string, finalKey: string, expectedEtag: string, expectedSize: number): Promise<FetchedObject | null> {
  const copy = presignConditionalCopy(cfg, sourceKey, finalKey, expectedEtag);
  const copied = await fetch(copy.url, { method: "PUT", headers: copy.headers });
  if (!copied.ok) return null;
  try {
    const frozen = await fetchObject(cfg.endpoint, cfg.bucket, finalKey, cfg);
    if (frozen && frozen.etag === expectedEtag && frozen.size === expectedSize) return frozen;
  } catch {
    // Fall through to cleanup: a copied destination is never published unless
    // its provider facts can be verified against the conditionally read source.
  }
  await deleteObject(cfg.endpoint, cfg.bucket, finalKey, cfg).catch(() => {});
  return null;
}

export async function resolvePhotosActor(db: PrismaClient, request: Request) {
  const token = readSessionToken(request.headers.get("cookie"));
  if (!token) return null;
  const [actor] = await db.$queryRawUnsafe<{ session_id: string; user_id: string }[]>(
    'SELECT s.id session_id,s.user_id FROM "Session" s JOIN "User" u ON u.id=s.user_id WHERE s.token_hash=$1 AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp() AND u.disabled_at IS NULL', hashOpaqueToken(token),
  );
  return actor ?? null;
}

export function photosRoute(request: Request, action: PhotosAction) {
  return handlePhotosRequest(request, action, { resolve: async (req) => {
    if (!readSessionToken(req.headers.get("cookie"))) return null;
    const { db, key, s3 } = getRuntime();
    const actor = await resolvePhotosActor(db, req);
    return actor ? new PhotosService(db, actor, key, s3, (k) => fetchObject(s3.endpoint, s3.bucket, k, s3), (source, final, etag, size) => promoteObject(s3, source, final, etag, size), (k) => deleteObject(s3.endpoint, s3.bucket, k, s3), (k) => probeObject(s3.endpoint, s3.bucket, k, s3)) : null;
  } });
}

export function photoReadRoute(request: Request, photoId: string) {
  const { db, s3 } = getRuntime();
  return handlePhotoRead(request, photoId, {
    resolve: async (req, id) => {
      const actor = await resolvePhotosActor(db, req);
      const [row] = await db.$queryRawUnsafe<{ object_key: string; is_public: boolean; is_owner: boolean }[]>(
        `SELECT p.object_key,(l.status='ACTIVE') is_public,(l.seller_id=$2::uuid) is_owner
         FROM "ListingPhoto" p JOIN "Listing" l ON l.id=p.listing_id
         WHERE p.id=$1::uuid AND p.finalized_at IS NOT NULL`, id, actor?.user_id ?? null,
      );
      return row ? { key: row.object_key, public: row.is_public, owner: row.is_owner } : null;
    },
    fetch: async (objectKey) => (await fetchObject(s3.endpoint, s3.bucket, objectKey, s3))?.bytes ?? null,
  });
}
