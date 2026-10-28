import "server-only";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { PrismaClient } from "../generated/prisma/client";
import { executeGuarded } from "../transactions/kernel";
import type { LockPlan, Tx } from "../transactions/locks";
import {
  PhotoFinalizeRequestSchema, PhotoPresignRequestSchema,
  type PhotoFinalizeRequest, type PhotoFinalizeResult, type PhotoPresign,
  type PhotoPresignRequest, type ListingPhoto,
} from "../../contracts/listings";
import { sniffImageMime } from "../listings/pricing";
import { generateObjectKey, presignPut, PRESIGN_TTL_SECONDS, type PresignConfig } from "./s3";
import { AuthorizationDenied, AuthorizationError } from "../auth/authorize";

export const PHOTO_PRESIGN_COMMAND = "ListingPhotoPresign.v1";
export const PHOTO_FINALIZE_COMMAND = "ListingPhotoFinalize.v1";
const MAX_PHOTOS = 15;
export const PHOTO_MAX_BYTES = 5 * 1024 * 1024;
// Short-lived upload capability TTL (named constant, not scattered). A presigned
// PUT cannot be revoked at the storage layer once issued; the short TTL plus
// finalize-time revalidation is what actually enforces withdrawal.
const UPLOAD_TTL_MS = PRESIGN_TTL_SECONDS * 1000;

type FinalizeToken = {
  kind: "PHOTO"; owner: string; listing_id: string; photo_id: string; object_key: string;
  content_type: "image/jpeg" | "image/png" | "image/webp"; size_bytes: number;
};

// The storage layer reports the object's bytes plus a content-derived ETag (and
// its exact byte size) so finalize can bind the validated object to a version.
export type FetchedObject = Readonly<{ bytes: Uint8Array; etag: string; size: number }>;
export type ObjectFetcher = (key: string) => Promise<FetchedObject | null>;
export type ObjectDeleter = (key: string) => Promise<void>;

type PhotoRow = {
  id: string; listing_id: string; object_key: string; position: number; label: string;
  etag: string | null; byte_size: bigint | number | null; finalized_at: Date | null;
  upload_token_hash: string | null; upload_token_expires_at: Date | null;
  upload_token_consumed_at: Date | null; upload_revoked_at: Date | null;
};

export class PhotosService {
  constructor(
    private readonly db: PrismaClient,
    private readonly actor: { user_id: string; session_id: string },
    private readonly key: Buffer,
    private readonly s3: PresignConfig,
    private readonly fetchObject: ObjectFetcher,
    private readonly deleteObject: ObjectDeleter,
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

  // Verified-seller gate (server-derived, re-read under the owner lock): a
  // verified identity is required to sell. Placed after ownership scoping.
  private async requireVerifiedSeller(tx: Tx) {
    const [row] = await tx.$queryRawUnsafe<{ verified: boolean }[]>(
      'SELECT (u.google_sub IS NOT NULL OR EXISTS(SELECT 1 FROM "AuthToken" t WHERE t.user_id=u.id AND t.kind=\'VERIFY\' AND t.consumed_at IS NOT NULL)) verified FROM "User" u WHERE u.id=$1::uuid',
      this.actor.user_id,
    );
    if (!row || !row.verified) throw new AuthorizationDenied(AuthorizationError.VERIFICATION_REQUIRED);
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
  // Server-owned display order: the smallest free position slot.
  private async nextPosition(tx: Tx, listingId: string): Promise<number> {
    const rows = await tx.$queryRawUnsafe<{ position: number }[]>('SELECT position FROM "ListingPhoto" WHERE listing_id=$1::uuid', listingId);
    const used = new Set(rows.map((r) => r.position));
    for (let p = 0; p < MAX_PHOTOS; p++) if (!used.has(p)) return p;
    return MAX_PHOTOS; // unreachable: count check runs first
  }
  private async photosOf(tx: Tx, listingId: string): Promise<ListingPhoto[]> {
    const rows = await tx.$queryRawUnsafe<{ id: string; object_key: string; position: number; label: string }[]>(
      'SELECT id,object_key,position,label FROM "ListingPhoto" WHERE listing_id=$1::uuid AND finalized_at IS NOT NULL ORDER BY position', listingId,
    );
    return rows.map((r) => ({ photo_id: r.id, object_key: r.object_key, position: r.position, label: r.label }));
  }

  // presign creates the photo row (pending capability) under the guarded kernel.
  // Position is SERVER-OWNED (next free slot); the client cannot set it. One
  // outstanding capability per photo row; the row is frozen at finalize.
  async presign(raw: PhotoPresignRequest): Promise<PhotoPresign> {
    const input = PhotoPresignRequestSchema.parse(raw);
    const result = await executeGuarded(this.db, {
      command: PHOTO_PRESIGN_COMMAND,
      schema: PhotoPresignRequestSchema,
      identity: { kind: "USER", ...this.actor },
      discover: () => this.plan(input.listing_id),
      authorize: (tx) => this.authorize(tx),
      validateNew: async (tx) => {
        const [l] = await tx.$queryRawUnsafe<{ status: string }[]>(
          'SELECT status FROM "Listing" WHERE id=$1::uuid AND seller_id=$2::uuid', input.listing_id, this.actor.user_id,
        );
        if (!l || l.status !== "ACTIVE") throw new Error("NOT_FOUND");
        await this.requireVerifiedSeller(tx);
        if ((await this.photoCount(tx, input.listing_id)) >= MAX_PHOTOS) throw new Error("PHOTO_COUNT");
      },
      mutate: async (tx, id) => {
        const position = await this.nextPosition(tx, input.listing_id);
        const objectKey = generateObjectKey(this.actor.user_id, input.listing_id);
        const expiresAt = new Date(Date.now() + UPLOAD_TTL_MS);
        const token: FinalizeToken = {
          kind: "PHOTO", owner: this.actor.user_id, listing_id: input.listing_id,
          photo_id: id, object_key: objectKey, content_type: input.content_type, size_bytes: input.size_bytes,
        };
        const finalizeToken = this.sign(token);
        const tokenHash = createHash("sha256").update(finalizeToken).digest("hex");
        await tx.$executeRawUnsafe(
          'INSERT INTO "ListingPhoto"(id,listing_id,object_key,position,label,upload_token_hash,upload_token_expires_at) VALUES ($1::uuid,$2::uuid,$3,$4::int,$5,$6,$7)',
          id, input.listing_id, objectKey, position, input.label ?? "", tokenHash, expiresAt,
        );
        return { resource_kind: "ListingPhoto", resource_id: id, result_version: 0, outcome: "ACCEPTED" };
      },
      project: async (tx, accepted) => {
        const [row] = await tx.$queryRawUnsafe<PhotoRow[]>(
          'SELECT id,listing_id,object_key,position,label,etag,byte_size::bigint,finalized_at,upload_token_hash,upload_token_expires_at,upload_token_consumed_at,upload_revoked_at FROM "ListingPhoto" WHERE id=$1::uuid AND listing_id=$2::uuid',
          accepted.resource_id, input.listing_id,
        );
        if (!row) throw new Error("NOT_FOUND");
        // Deterministic token reconstruction (no nonce/clock in the payload):
        // on idempotent recovery the re-signed token is byte-identical to the
        // original, so the stored upload_token_hash still matches at finalize.
        const token: FinalizeToken = {
          kind: "PHOTO", owner: this.actor.user_id, listing_id: row.listing_id,
          photo_id: row.id, object_key: row.object_key, content_type: input.content_type, size_bytes: input.size_bytes,
        };
        const finalizeToken = this.sign(token);
        const put = presignPut(this.s3, row.object_key, input.content_type, input.size_bytes, Date.now(), PRESIGN_TTL_SECONDS);
        return {
          photo_id: row.id, listing_id: row.listing_id, object_key: row.object_key,
          upload_url: put.url, upload_method: "PUT" as const, content_type: input.content_type,
          position: row.position, label: row.label,
          finalize_token: finalizeToken, expires_at: row.upload_token_expires_at!.toISOString(),
        };
      },
    }, input.idempotency_key, input);
    return result.current;
  }

  // finalize verifies the real uploaded object (size + magic bytes + ETag),
  // re-reads the capability under the guarded LISTING recipe, re-fetches to
  // close the sniff-then-commit race, then freezes the row with the bound ETag.
  async finalize(raw: PhotoFinalizeRequest): Promise<PhotoFinalizeResult> {
    const input = PhotoFinalizeRequestSchema.parse(raw);
    const token = this.verify<FinalizeToken>(input.finalize_token, "PHOTO");
    if (token.listing_id !== input.listing_id) throw new Error("FORBIDDEN");
    const tokenHash = createHash("sha256").update(input.finalize_token).digest("hex");
    const first = await this.fetchObject(token.object_key);
    if (!first) throw new Error("UPLOAD_MISSING");
    if (first.size > PHOTO_MAX_BYTES || first.size !== token.size_bytes) throw new Error("PHOTO_SIZE");
    if (sniffImageMime(first.bytes) !== token.content_type) throw new Error("PHOTO_MIME");
    let result: { current: { listing_id: string; photos: ListingPhoto[] } };
    try {
      result = await executeGuarded(this.db, {
      command: PHOTO_FINALIZE_COMMAND,
      schema: PhotoFinalizeRequestSchema,
      identity: { kind: "USER", ...this.actor },
      discover: () => this.plan(token.listing_id),
      authorize: (tx) => this.authorize(tx),
      validateNew: async (tx) => {
        // Revocation is checked before the listing-status gate: a close/withdraw
        // revokes the capability even though the listing is no longer ACTIVE, and
        // that refusal must report PREVIEW_EXPIRED (triggering orphan cleanup)
        // rather than NOT_FOUND.
        const [cap] = await tx.$queryRawUnsafe<PhotoRow[]>(
          'SELECT id,listing_id,object_key,position,label,etag,byte_size::bigint,finalized_at,upload_token_hash,upload_token_expires_at,upload_token_consumed_at,upload_revoked_at FROM "ListingPhoto" WHERE id=$1::uuid AND listing_id=$2::uuid',
          token.photo_id, token.listing_id,
        );
        if (!cap) throw new Error("FORBIDDEN");
        if (cap.upload_token_hash !== tokenHash) throw new Error("FORBIDDEN");
        if (cap.finalized_at !== null || cap.upload_token_consumed_at !== null) throw new Error("PHOTO_OVERWRITE");
        if (cap.upload_revoked_at !== null) throw new Error("PREVIEW_EXPIRED");
        if (!cap.upload_token_expires_at || cap.upload_token_expires_at.getTime() <= Date.now()) throw new Error("PREVIEW_EXPIRED");
        const [l] = await tx.$queryRawUnsafe<{ status: string }[]>(
          'SELECT status FROM "Listing" WHERE id=$1::uuid AND seller_id=$2::uuid', token.listing_id, this.actor.user_id,
        );
        if (!l || l.status !== "ACTIVE") throw new Error("NOT_FOUND");
        await this.requireVerifiedSeller(tx);
        // Sniff-then-commit race: re-fetch and require an unchanged ETag+size so
        // the object we are about to bind is byte-identical to the sniffed one.
        const second = await this.fetchObject(token.object_key);
        if (!second || second.etag !== first.etag || second.size !== first.size) throw new Error("PHOTO_MIME");
      },
      mutate: async (tx) => {
        const rows = await tx.$executeRawUnsafe(
          'UPDATE "ListingPhoto" SET etag=$1,byte_size=$2,finalized_at=clock_timestamp(),upload_token_consumed_at=clock_timestamp() WHERE id=$3::uuid AND finalized_at IS NULL AND upload_token_consumed_at IS NULL AND upload_revoked_at IS NULL AND upload_token_hash=$4',
          first.etag, first.size, token.photo_id, tokenHash,
        );
        if (rows !== 1) throw new Error("PHOTO_OVERWRITE");
        return { resource_kind: "ListingPhoto", resource_id: token.photo_id, result_version: 0, outcome: "ACCEPTED" };
      },
      project: async (tx) => {
        const photos = await this.photosOf(tx, token.listing_id);
        return { listing_id: token.listing_id, photos };
      },
    }, input.idempotency_key, input);
    } catch (error) {
      // Orphan control: a finalize refused because the capability was revoked
      // (close) or expired must remove the object the client uploaded. The
      // presigned PUT itself cannot be revoked at the storage layer; this
      // delete is what turns a late upload into an unreachable, then removed,
      // object rather than a leaked one.
      const message = error instanceof Error ? error.message : "";
      if (message === "PREVIEW_EXPIRED") { await this.deleteObject(token.object_key).catch(() => {}); }
      throw error;
    }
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
      if (parsed.owner !== this.actor.user_id || parsed.kind !== kind) throw new Error();
      return parsed;
    } catch { throw new Error("FORBIDDEN"); }
  }
}
