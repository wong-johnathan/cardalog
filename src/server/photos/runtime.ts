import "server-only";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../generated/prisma/client";
import { readSessionToken } from "../auth/cookie";
import { hashOpaqueToken } from "../auth/token";
import { PhotosService } from "./service";
import { handlePhotosRequest, type PhotosAction } from "./http";
import type { PresignConfig } from "./s3";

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
    s3: { endpoint, region, bucket, accessKeyId, secretAccessKey },
  };
  return runtime;
}

async function fetchObject(endpoint: string, bucket: string, key: string): Promise<Uint8Array | null> {
  const res = await fetch(`${endpoint.replace(/\/$/, "")}/${bucket}/${key}`);
  if (!res.ok) return null;
  return new Uint8Array(await res.arrayBuffer());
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
    return actor ? new PhotosService(db, actor, key, s3, (k) => fetchObject(s3.endpoint, s3.bucket, k)) : null;
  } });
}
