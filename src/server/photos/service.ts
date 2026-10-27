import "server-only";
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { PrismaClient } from "../generated/prisma/client";
import { executeGuarded } from "../transactions/kernel";
import type { LockPlan, Tx } from "../transactions/locks";
import {
  PhotoFinalizeRequestSchema, PhotoPresignRequestSchema,
  type PhotoFinalizeRequest, type PhotoFinalizeResult, type PhotoPresign,
  type PhotoPresignRequest,
} from "../../contracts/listings";
import { sniffImageMime } from "../listings/pricing";
import { generateObjectKey, presignPut, type PresignConfig } from "./s3";

export const PHOTO_COMMAND = "ListingPhotoFinalize.v1";
const MAX_PHOTOS = 15;
const MAX_BYTES = 5 * 1024 * 1024;

type FinalizeToken = {
  kind: "PHOTO"; owner: string; listing_id: string; object_key: string;
  position: number; label: string; content_type: "image/jpeg" | "image/png" | "image/webp";
  size_bytes: number; expires: number;
};

export type ObjectFetcher = (key: string) => Promise<Uint8Array | null>;

export class PhotosService {
  constructor(
    private readonly db: PrismaClient,
    private readonly actor: { user_id: string; session_id: string },
    private readonly key: Buffer,
    private readonly s3: PresignConfig,
    private readonly fetchObject: ObjectFetcher,
  ) {
    if (key.length < 32) throw new Error("LISTINGS_KEY_REQUIRED");
  }

  private async authorize(tx: Tx) {
    const rows = await tx.$queryRawUnsafe<{ id: string }[]>(
      'SELECT s.id FROM "Session" s JOIN "User" u ON u.id=s.user_id WHERE s.id=$1::uuid AND s.user_id=$2::uuid AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp() AND u.disabled_at IS NULL',
      this.actor.session_id, this.actor.user_id,
    );
    if (!rows.length) throw new Error("FORBIDDEN");
  }

  private async plan(listingId: string): Promise<LockPlan> {
    return { kind: "OWNER", owner: this.actor.user_id, variant: await this.listingVariant(listingId), listing_ids: [listingId], reservation_ids: [], lot_ids: [] };
  }
  private async listingVariant(listingId: string): Promise<string> {
    const [row] = await this.db.$queryRawUnsafe<{ variant_id: string }[]>(
      'SELECT variant_id FROM "Listing" WHERE id=$1::uuid AND seller_id=$2::uuid', listingId, this.actor.user_id,
    );
    if (!row) throw new Error("NOT_FOUND");
    return row.variant_id;
  }
  private async photoCount(tx: Tx, listingId: string): Promise<number> {
    const [row] = await tx.$queryRawUnsafe<{ n: number }[]>('SELECT count(*)::int n FROM "ListingPhoto" WHERE listing_id=$1::uuid', listingId);
    return row?.n ?? 0;
  }

  // presign does not write; it binds an upload to the owner + listing + key.
  async presign(raw: PhotoPresignRequest): Promise<PhotoPresign> {
    const input = PhotoPresignRequestSchema.parse(raw);
    return this.db.$transaction(async (tx) => {
      await this.authorize(tx);
      await this.listingVariant(input.listing_id); // owner + existence
      const [l] = await tx.$queryRawUnsafe<{ status: string }[]>('SELECT status FROM "Listing" WHERE id=$1::uuid', input.listing_id);
      if (!l || l.status !== "ACTIVE") throw new Error("NOT_FOUND");
      if ((await this.photoCount(tx, input.listing_id)) >= MAX_PHOTOS) throw new Error("PHOTO_COUNT");
      const objectKey = generateObjectKey(this.actor.user_id, input.listing_id);
      const put = presignPut(this.s3, objectKey, input.content_type, input.size_bytes);
      const expires = put.expiresAt;
      const token: FinalizeToken = {
        kind: "PHOTO", owner: this.actor.user_id, listing_id: input.listing_id,
        object_key: objectKey, position: input.position, label: input.label ?? "", content_type: input.content_type,
        size_bytes: input.size_bytes, expires,
      };
      return {
        photo_id: randomUUID(), listing_id: input.listing_id, object_key: objectKey,
        upload_url: put.url, upload_method: "PUT", content_type: input.content_type,
        position: input.position, label: input.label ?? "",
        finalize_token: this.sign(token), expires_at: new Date(expires).toISOString(),
      };
    }, { isolationLevel: "RepeatableRead" });
  }

  // finalize verifies the real uploaded object (size + magic bytes), then records
  // the photo through the guarded LISTING recipe. Requires migration 020
  // (ListingPhoto INSERT/UPDATE/DELETE admission under the LISTING recipe).
  async finalize(raw: PhotoFinalizeRequest): Promise<PhotoFinalizeResult> {
    const input = PhotoFinalizeRequestSchema.parse(raw);
    const token = this.verify<FinalizeToken>(input.finalize_token, "PHOTO");
    if (token.listing_id !== input.listing_id) throw new Error("FORBIDDEN");
    if (token.expires <= Date.now()) throw new Error("PREVIEW_EXPIRED");
    const bytes = await this.fetchObject(token.object_key);
    if (!bytes) throw new Error("UPLOAD_MISSING");
    if (bytes.byteLength > MAX_BYTES || bytes.byteLength !== token.size_bytes) throw new Error("PHOTO_SIZE");
    if (sniffImageMime(bytes) !== token.content_type) throw new Error("PHOTO_MIME");
    const result = await executeGuarded(this.db, {
      command: PHOTO_COMMAND,
      schema: PhotoFinalizeRequestSchema,
      identity: { kind: "USER", ...this.actor },
      discover: async () => this.plan(token.listing_id),
      authorize: (tx) => this.authorize(tx),
      validateNew: async (tx) => {
        const [l] = await tx.$queryRawUnsafe<{ status: string }[]>(
          'SELECT status FROM "Listing" WHERE id=$1::uuid AND seller_id=$2::uuid', token.listing_id, this.actor.user_id,
        );
        if (!l || l.status !== "ACTIVE") throw new Error("NOT_FOUND");
        if ((await this.photoCount(tx, token.listing_id)) >= MAX_PHOTOS) throw new Error("PHOTO_COUNT");
        const [dup] = await tx.$queryRawUnsafe<{ n: number }[]>(
          'SELECT count(*)::int n FROM "ListingPhoto" WHERE (object_key=$1 OR (listing_id=$2::uuid AND position=$3::int))', token.object_key, token.listing_id, token.position,
        );
        if ((dup?.n ?? 0) > 0) throw new Error("PHOTO_OVERWRITE");
      },
      mutate: async (tx, id) => {
        await tx.$executeRawUnsafe(
          'INSERT INTO "ListingPhoto"(id,listing_id,object_key,position,label) VALUES ($1::uuid,$2::uuid,$3,$4::int,$5)',
          id, token.listing_id, token.object_key, token.position, token.label,
        );
        return { resource_kind: "ListingPhoto", resource_id: id, result_version: 0, outcome: "ACCEPTED" };
      },
      project: async (tx) => {
        const rows = await tx.$queryRawUnsafe<{ id: string; object_key: string; position: number; label: string }[]>(
          'SELECT id,object_key,position,label FROM "ListingPhoto" WHERE listing_id=$1::uuid ORDER BY position', token.listing_id,
        );
        return { listing_id: token.listing_id, photos: rows.map((r) => ({ photo_id: r.id, object_key: r.object_key, position: r.position, label: r.label })) };
      },
    }, input.idempotency_key, input);
    return { listing_id: result.current.listing_id, photos: result.current.photos };
  }

  private sign(token: FinalizeToken): string {
    const payload = Buffer.from(JSON.stringify(token)).toString("base64url");
    return `${payload}.${createHmac("sha256", this.key).update(payload).digest("base64url")}`;
  }
  private verify<T extends FinalizeToken>(token: string, kind: string): T {
    try {
      const parts = token.split(".");
      if (parts.length !== 2) throw new Error();
      const [payload, mac] = parts as [string, string];
      const expected = createHmac("sha256", this.key).update(payload).digest();
      const actual = Buffer.from(mac, "base64url");
      if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) throw new Error();
      const parsed = JSON.parse(Buffer.from(payload, "base64url").toString()) as T;
      if (parsed.owner !== this.actor.user_id || parsed.kind !== kind || !Number.isSafeInteger(parsed.expires)) throw new Error();
      return parsed;
    } catch { throw new Error("FORBIDDEN"); }
  }
}
