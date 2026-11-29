import "server-only";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { PrismaClient } from "../generated/prisma/client";
import { executeGuarded } from "../transactions/kernel";
import type { LockPlan, Tx } from "../transactions/locks";
import {
  PhotoAbandonRequestSchema, PhotoFinalizeRequestSchema, PhotoPresignRequestSchema,
  PhotoReconcileRequestSchema, PhotoSaveRequestSchema, PhotoUploadReconciliationSchema,
  type PhotoAbandonRequest, type PhotoAbandonResult,
  type PhotoFinalizeRequest, type PhotoFinalizeResult, type PhotoPresign,
  type PhotoPresignRequest, type ListingPhoto, type PhotoReconcileRequest,
  type PhotoSaveRequest, type PhotoSaveResult, type PhotoUploadReconciliation,
} from "../../contracts/listings";
import { sniffImageMime } from "../listings/pricing";
import { presignPut, PRESIGN_TTL_SECONDS, type PresignConfig } from "./s3";

export const PHOTO_PRESIGN_COMMAND = "ListingPhotoPresign.v1";
export const PHOTO_FINALIZE_COMMAND = "ListingPhotoFinalize.v1";
export const PHOTO_SAVE_COMMAND = "ListingPhotosSave.v1";
export const PHOTO_RECONCILE_COMMAND = "ListingPhotoReconcile.v1";
export const PHOTO_ABANDON_COMMAND = "ListingPhotoAbandon.v1";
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
export type ObjectPromoter = (sourceKey: string, finalKey: string, expectedEtag: string, expectedSize: number) => Promise<FetchedObject | null>;
export type ObjectProbe = (key: string) => Promise<"PRESENT_UNVERIFIED" | "MISSING" | "UNKNOWN">;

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
    private readonly promoteObject: ObjectPromoter,
    private readonly deleteObject: ObjectDeleter,
    private readonly probeObject: ObjectProbe = async () => "UNKNOWN",
  ) {
    if (key.length < 32) throw new Error("LISTINGS_KEY_REQUIRED");
  }

  private stagingKey(listingId: string, photoId: string) {
    return `${this.actor.user_id}/${listingId}/staging/${photoId}`;
  }

  private finalKey(listingId: string, photoId: string) {
    return `${this.actor.user_id}/${listingId}/final/${photoId}`;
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
    // Use a stable domain message across production route chunk boundaries;
    // HTTP adapters still accept the typed/structural form from shared auth.
    if (!row || !row.verified) throw new Error("VERIFICATION_REQUIRED");
  }

  private async plan(tx: Tx, listingId: string): Promise<LockPlan> {
    return { kind: "OWNER", owner: this.actor.user_id, variant: await this.listingVariant(tx, listingId), listing_ids: [listingId], reservation_ids: [], lot_ids: [] };
  }
  private async listingVariant(tx: Tx, listingId: string): Promise<string> {
    const [row] = await tx.$queryRawUnsafe<{ variant_id: string }[]>(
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
    const rows = await tx.$queryRawUnsafe<{ id: string; position: number; label: string }[]>(
      'SELECT id,position,label FROM "ListingPhoto" WHERE listing_id=$1::uuid AND finalized_at IS NOT NULL ORDER BY position', listingId,
    );
    return rows.map((r) => ({ photo_id: r.id, image_url: `/api/photos/${r.id}`, position: r.position, label: r.label }));
  }

  private async reconciliationProjection(
    tx: Tx,
    listingId: string,
    selectedIds: readonly string[],
    mutation: PhotoUploadReconciliation["mutation"] = null,
  ): Promise<PhotoUploadReconciliation> {
    const [listing] = await tx.$queryRawUnsafe<{ version: number; status: "ACTIVE" | "CLOSED" }[]>(
      'SELECT version,status::text status FROM "Listing" WHERE id=$1::uuid AND seller_id=$2::uuid',
      listingId, this.actor.user_id,
    );
    if (!listing) throw new Error("NOT_FOUND");
    const rows = await tx.$queryRawUnsafe<PhotoRow[]>(
      'SELECT id,listing_id,object_key,position,label,etag,byte_size::bigint,finalized_at,upload_token_hash,upload_token_expires_at,upload_token_consumed_at,upload_revoked_at FROM "ListingPhoto" WHERE listing_id=$1::uuid ORDER BY position,id',
      listingId,
    );
    const photos = rows.filter((row) => row.finalized_at !== null)
      .map((row) => ({ photo_id: row.id, image_url: `/api/photos/${row.id}`, position: row.position, label: row.label }));
    const pending = rows.filter((row) => row.finalized_at === null).map((row) => ({
      photo_id: row.id,
      position: row.position,
      label: row.label,
      expires_at: row.upload_token_expires_at?.toISOString() ?? null,
      state: row.upload_revoked_at !== null ? "REVOKED" as const
        : row.upload_token_consumed_at !== null || row.upload_token_expires_at === null ? "INVALID" as const
          : row.upload_token_expires_at.getTime() <= Date.now() ? "EXPIRED" as const : "ACTIVE" as const,
      bytes: "UNOBSERVED" as const,
    }));
    const byId = new Map(rows.map((row) => [row.id, row]));
    const abandoned = mutation?.state === "COMMITTED" && mutation.accepted?.command === PHOTO_ABANDON_COMMAND
      ? mutation.photo_id : null;
    return PhotoUploadReconciliationSchema.parse({
      listing_id: listingId,
      version: listing.version,
      status: listing.status,
      photos,
      pending,
      selected: selectedIds.map((photoId) => ({
        photo_id: photoId,
        state: byId.get(photoId)?.finalized_at !== null && byId.has(photoId) ? "FINALIZED"
          : byId.has(photoId) ? "PENDING" : abandoned === photoId ? "ABANDONED" : "ABSENT",
      })),
      capacity: { limit: MAX_PHOTOS, occupied: rows.length, available: MAX_PHOTOS - rows.length },
      mutation,
    });
  }

  async reconcile(raw: PhotoReconcileRequest): Promise<PhotoUploadReconciliation> {
    const input = PhotoReconcileRequestSchema.parse(raw);
    const read = async () => this.db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe("SET TRANSACTION READ ONLY");
      await this.authorize(tx);
      const [row] = await tx.$queryRawUnsafe<{ value: unknown }[]>(
        'SELECT listing_photo_reconcile_v1($1::uuid,$2::uuid,$3::uuid,$4::jsonb) value',
        this.actor.user_id,
        this.actor.session_id,
        input.listing_id,
        JSON.stringify({ photo_ids: input.photo_ids, mutation: input.mutation }),
      );
      return PhotoUploadReconciliationSchema.parse(row?.value);
    }, { isolationLevel: "ReadCommitted" });
    const initial = await read();
    if (input.probe_photo_id === null) return initial;
    const key = await this.db.$transaction(async (tx) => {
      await this.authorize(tx);
      const [row] = await tx.$queryRawUnsafe<{ id: string; listing_id: string }[]>(
        `SELECT p.id,p.listing_id FROM "ListingPhoto" p JOIN "Listing" l ON l.id=p.listing_id
         WHERE p.id=$1::uuid AND p.listing_id=$2::uuid AND l.seller_id=$3::uuid AND p.finalized_at IS NULL`,
        input.probe_photo_id, input.listing_id, this.actor.user_id,
      );
      // The persisted object_key is the final destination, not the pending
      // upload. Derive staging only after authorizing this owner's pending row.
      return row ? this.stagingKey(row.listing_id, row.id) : null;
    }, { isolationLevel: "RepeatableRead" });
    if (!key) return read();
    const observed = await this.probeObject(key).catch(() => "UNKNOWN" as const);
    const current = await read();
    return {
      ...current,
      pending: current.pending.map((photo) => photo.photo_id === input.probe_photo_id ? { ...photo, bytes: observed } : photo),
    };
  }

  async abandon(raw: PhotoAbandonRequest): Promise<PhotoAbandonResult> {
    const input = PhotoAbandonRequestSchema.parse(raw);
    const result = await executeGuarded(this.db, {
      command: PHOTO_ABANDON_COMMAND,
      schema: PhotoAbandonRequestSchema,
      identity: { kind: "USER", ...this.actor },
      discover: (tx) => this.plan(tx, input.listing_id),
      authorize: (tx) => this.authorize(tx),
      validateNew: async (tx) => {
        await this.requireVerifiedSeller(tx);
        const [listing] = await tx.$queryRawUnsafe<{ version: number; status: string }[]>(
          'SELECT version,status FROM "Listing" WHERE id=$1::uuid AND seller_id=$2::uuid', input.listing_id, this.actor.user_id,
        );
        const [photo] = await tx.$queryRawUnsafe<Pick<PhotoRow, "finalized_at" | "upload_token_consumed_at">[]>(
          'SELECT finalized_at,upload_token_consumed_at FROM "ListingPhoto" WHERE id=$1::uuid AND listing_id=$2::uuid FOR UPDATE',
          input.photo_id, input.listing_id,
        );
        if (photo?.finalized_at !== null && photo) throw new Error("PHOTO_ALREADY_FINALIZED");
        if (!listing || listing.status !== "ACTIVE" || !photo) throw new Error("NOT_FOUND");
        if (listing.version !== input.expected_version) throw new Error("PREVIEW_STALE");
        if (photo.upload_token_consumed_at !== null) throw new Error("PHOTO_ALREADY_FINALIZED");
      },
      mutate: async (tx) => {
        const [retired] = await tx.$queryRawUnsafe<{ id: string }[]>(
          'SELECT listing_photo_pending_retire_v1($1::uuid,$2::uuid,$3::bigint,$4::uuid) id',
          input.listing_id, input.photo_id, input.expected_version, this.actor.session_id,
        );
        if (retired?.id !== input.photo_id) throw new Error("PHOTO_REMOVE_FAILED");
        const [listing] = await tx.$queryRawUnsafe<{ version: number; variant_id: string }[]>(
          `UPDATE "Listing" SET version=version+1 WHERE id=$1::uuid AND seller_id=$2::uuid
           AND version=$3::bigint AND status='ACTIVE' RETURNING version,variant_id`,
          input.listing_id, this.actor.user_id, input.expected_version,
        );
        if (!listing) throw new Error("PREVIEW_STALE");
        await tx.$executeRawUnsafe(
          'UPDATE "StockVersion" SET version=version+1 WHERE user_id=$1::uuid AND variant_id=$2::uuid',
          this.actor.user_id, listing.variant_id,
        );
        return { resource_kind: "Listing", resource_id: input.listing_id, result_version: listing.version, outcome: "ACCEPTED" };
      },
      project: async (tx, accepted) => {
        const acceptedProjection = {
          command: PHOTO_ABANDON_COMMAND,
          resource_kind: "Listing" as const,
          resource_id: accepted.resource_id,
          result_version: accepted.result_version,
          outcome: "ACCEPTED" as const,
        } as const;
        const current = await this.reconciliationProjection(tx, input.listing_id, [input.photo_id], {
          state: "COMMITTED",
          accepted: acceptedProjection,
          photo_id: input.photo_id,
        });
        return { accepted: acceptedProjection, abandoned_photo_id: input.photo_id, current };
      },
    }, input.idempotency_key, input);
    return result.current;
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
      discover: (tx) => this.plan(tx, input.listing_id),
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
        const objectKey = this.finalKey(input.listing_id, id);
        const stagingKey = this.stagingKey(input.listing_id, id);
        // SigV4 records signing time at whole-second precision. Persist the same
        // precision so every exact-key projection can sign to one immutable
        // absolute deadline instead of extending it by another TTL.
        const expiresAt = new Date(Math.floor(Date.now() / 1_000) * 1_000 + UPLOAD_TTL_MS);
        const token: FinalizeToken = {
          kind: "PHOTO", owner: this.actor.user_id, listing_id: input.listing_id,
          photo_id: id, object_key: stagingKey, content_type: input.content_type, size_bytes: input.size_bytes,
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
        if (row.finalized_at !== null || row.upload_token_consumed_at !== null) throw new Error("PHOTO_OVERWRITE");
        if (row.upload_revoked_at !== null || !row.upload_token_expires_at || row.upload_token_expires_at.getTime() <= Date.now()) throw new Error("PREVIEW_EXPIRED");
        // Deterministic token reconstruction (no nonce/clock in the payload):
        // on idempotent recovery the re-signed token is byte-identical to the
        // original, so the stored upload_token_hash still matches at finalize.
        const token: FinalizeToken = {
          kind: "PHOTO", owner: this.actor.user_id, listing_id: row.listing_id,
          photo_id: row.id, object_key: this.stagingKey(row.listing_id, row.id), content_type: input.content_type, size_bytes: input.size_bytes,
        };
        const finalizeToken = this.sign(token);
        const put = presignPut(
          { ...this.s3, endpoint:this.s3.publicEndpoint ?? this.s3.endpoint },
          token.object_key,
          input.content_type,
          input.size_bytes,
          row.upload_token_expires_at.getTime() - UPLOAD_TTL_MS,
          PRESIGN_TTL_SECONDS,
        );
        return {
          photo_id: row.id, listing_id: row.listing_id,
          upload_url: put.url, upload_method: "PUT" as const, content_type: input.content_type,
          position: row.position, label: row.label,
          finalize_token: finalizeToken, expires_at: row.upload_token_expires_at!.toISOString(),
        };
      },
    }, input.idempotency_key, input);
    return result.current;
  }

  // finalize verifies the staging object (size + magic bytes + ETag), re-reads
  // the capability under the guarded LISTING recipe, then conditionally promotes
  // those exact bytes to a server-owned final key before freezing the row.
  async finalize(raw: PhotoFinalizeRequest): Promise<PhotoFinalizeResult> {
    const input = PhotoFinalizeRequestSchema.parse(raw);
    const token = this.verify<FinalizeToken>(input.finalize_token, "PHOTO");
    if (token.listing_id !== input.listing_id) throw new Error("FORBIDDEN");
    const tokenHash = createHash("sha256").update(input.finalize_token).digest("hex");
    if (token.object_key !== this.stagingKey(token.listing_id, token.photo_id)) throw new Error("FORBIDDEN");
    const finalKey = this.finalKey(token.listing_id, token.photo_id);
    try {
      const recovered = await this.recoverFinalized(input, token, tokenHash, finalKey);
      if (recovered) {
        await this.deleteObject(token.object_key).catch(() => {});
        return recovered;
      }
    } catch (error) {
      await this.deleteObject(token.object_key).catch(() => {});
      throw error;
    }
    let first: FetchedObject | null = null;
    let promoted: FetchedObject | null = null;
    let result: { current: { listing_id: string; photos: ListingPhoto[] } };
    try {
      first = await this.fetchObject(token.object_key);
      if (!first) throw new Error("UPLOAD_MISSING");
      if (first.size > PHOTO_MAX_BYTES || first.size !== token.size_bytes) throw new Error("PHOTO_SIZE");
      if (sniffImageMime(first.bytes) !== token.content_type) throw new Error("PHOTO_MIME");
      result = await executeGuarded(this.db, {
      command: PHOTO_FINALIZE_COMMAND,
      schema: PhotoFinalizeRequestSchema,
      identity: { kind: "USER", ...this.actor },
      discover: (tx) => this.plan(tx, token.listing_id),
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
        promoted = await this.promoteObject(token.object_key, finalKey, first!.etag, first!.size);
        if (!promoted || promoted.etag !== first!.etag || promoted.size !== first!.size) throw new Error("PHOTO_CONDITION_FAILED");
      },
      mutate: async (tx) => {
        const rows = await tx.$executeRawUnsafe(
          'UPDATE "ListingPhoto" SET etag=$1,byte_size=$2,finalized_at=clock_timestamp(),upload_token_consumed_at=clock_timestamp() WHERE id=$3::uuid AND object_key=$4 AND finalized_at IS NULL AND upload_token_consumed_at IS NULL AND upload_revoked_at IS NULL AND upload_token_hash=$5',
          promoted!.etag, promoted!.size, token.photo_id, finalKey, tokenHash,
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
      await this.deleteObject(token.object_key).catch(() => {});
      if (promoted && (await this.isCommittedFinal(token.photo_id, finalKey)) === false) await this.deleteObject(finalKey).catch(() => {});
      throw error;
    }
    await this.deleteObject(token.object_key).catch(() => {});
    return { listing_id: result.current.listing_id, photos: result.current.photos };
  }

  private async isCommittedFinal(photoId: string, finalKey: string): Promise<boolean | null> {
    try {
      const rows = await this.db.$queryRawUnsafe<{ n: number }[]>(
        'SELECT count(*)::int n FROM "ListingPhoto" p JOIN "Listing" l ON l.id=p.listing_id WHERE p.id=$1::uuid AND p.object_key=$2 AND p.finalized_at IS NOT NULL AND l.seller_id=$3::uuid',
        photoId, finalKey, this.actor.user_id,
      );
      return rows[0]?.n === 1;
    } catch {
      // An unavailable reconciliation read is not proof that a commit failed.
      // Preserve the server-owned final object for same-key recovery; the
      // bounded terminal sweeper removes it once the capability expires/revokes.
      return null;
    }
  }

  private async recoverFinalized(input: PhotoFinalizeRequest, token: FinalizeToken, tokenHash: string, finalKey: string): Promise<PhotoFinalizeResult | null> {
    const row = await this.db.$transaction(async (tx) => {
      await this.authorize(tx);
      const rows = await tx.$queryRawUnsafe<(PhotoRow & { receipt_id: string | null })[]>(
        `SELECT p.id,p.listing_id,p.object_key,p.position,p.label,p.etag,p.byte_size::bigint,p.finalized_at,p.upload_token_hash,p.upload_token_expires_at,p.upload_token_consumed_at,p.upload_revoked_at,r.id receipt_id
         FROM "ListingPhoto" p JOIN "Listing" l ON l.id=p.listing_id
         LEFT JOIN "MutationPrincipal" mp ON mp.user_id=$1::uuid
         LEFT JOIN "MutationReceipt" r ON r.principal_id=mp.id AND r.command=$2 AND r.client_key=$3 AND r.resource_id=p.id
         WHERE p.id=$4::uuid AND p.listing_id=$5::uuid AND l.seller_id=$1::uuid`,
        this.actor.user_id, PHOTO_FINALIZE_COMMAND, input.idempotency_key, token.photo_id, token.listing_id,
      );
      return rows[0];
    }, { isolationLevel: "RepeatableRead" });
    if (!row?.finalized_at) return null;
    if (!row.receipt_id || row.upload_token_hash !== tokenHash || row.object_key !== finalKey || !row.etag || row.byte_size === null) throw new Error("PHOTO_OVERWRITE");
    const frozen = await this.fetchObject(finalKey);
    if (!frozen || frozen.etag !== row.etag || frozen.size !== Number(row.byte_size)) throw new Error("PHOTO_OVERWRITE");
    const photos = await this.db.$transaction((tx) => this.photosOf(tx, token.listing_id), { isolationLevel: "RepeatableRead" });
    return { listing_id: token.listing_id, photos };
  }

  async save(listingId: string, raw: PhotoSaveRequest): Promise<PhotoSaveResult> {
    const input = PhotoSaveRequestSchema.parse(raw);
    const result = await executeGuarded(this.db, {
      command: PHOTO_SAVE_COMMAND,
      schema: PhotoSaveRequestSchema,
      identity: { kind: "USER", ...this.actor },
      discover: (tx) => this.plan(tx, listingId),
      authorize: (tx) => this.authorize(tx),
      validateNew: async (tx) => {
        await this.requireVerifiedSeller(tx);
        const [listing] = await tx.$queryRawUnsafe<{ version: number; status: string }[]>(
          'SELECT version,status FROM "Listing" WHERE id=$1::uuid AND seller_id=$2::uuid', listingId, this.actor.user_id);
        if (!listing || listing.status !== "ACTIVE") throw new Error("NOT_FOUND");
        if (listing.version !== input.expected_version) throw new Error("PREVIEW_STALE");
        const [pending] = await tx.$queryRawUnsafe<{ n: number }[]>('SELECT count(*)::int n FROM "ListingPhoto" WHERE listing_id=$1::uuid AND finalized_at IS NULL', listingId);
        if ((pending?.n ?? 0) !== 0) throw new Error("PHOTO_PENDING");
        const rows = await tx.$queryRawUnsafe<{ id: string }[]>('SELECT id FROM "ListingPhoto" WHERE listing_id=$1::uuid AND finalized_at IS NOT NULL ORDER BY id', listingId);
        const current = new Set(rows.map((row) => row.id));
        if (input.photos.some((photo) => !current.has(photo.photo_id))) throw new Error("PHOTO_SET_MISMATCH");
      },
      mutate: async (tx) => {
        const desiredIds = input.photos.map((photo) => photo.photo_id);
        const labels = input.photos.map((photo) => photo.label);
        const removed = await tx.$queryRawUnsafe<{ id: string }[]>(
          'SELECT id FROM "ListingPhoto" WHERE listing_id=$1::uuid AND finalized_at IS NOT NULL AND NOT (id=ANY($2::uuid[])) ORDER BY id', listingId, desiredIds);
        if (removed.length) {
          const [count] = await tx.$queryRawUnsafe<{ n: number }[]>('SELECT listing_photo_remove_enqueue_v1($1::uuid,$2::uuid[]) n', listingId, removed.map((row) => row.id));
          if (count?.n !== removed.length) throw new Error("PHOTO_REMOVE_FAILED");
        }
        if (desiredIds.length) {
          const changed = await tx.$executeRawUnsafe(`UPDATE "ListingPhoto" p SET position=m.ordinal::int-1,label=m.label
            FROM unnest($1::uuid[],$2::text[]) WITH ORDINALITY m(id,label,ordinal)
            WHERE p.id=m.id AND p.listing_id=$3::uuid AND p.finalized_at IS NOT NULL`, desiredIds, labels, listingId);
          if (changed !== desiredIds.length) throw new Error("PHOTO_SET_MISMATCH");
        }
        const rows = await tx.$queryRawUnsafe<{ version: number; variant_id: string }[]>(
          'UPDATE "Listing" SET version=version+1 WHERE id=$1::uuid AND seller_id=$2::uuid AND version=$3::bigint AND status=\'ACTIVE\' RETURNING version,variant_id',
          listingId, this.actor.user_id, input.expected_version);
        if (!rows.length) throw new Error("PREVIEW_STALE");
        await tx.$executeRawUnsafe('UPDATE "StockVersion" SET version=version+1 WHERE user_id=$1::uuid AND variant_id=$2::uuid', this.actor.user_id, rows[0]!.variant_id);
        return { resource_kind: "Listing", resource_id: listingId, result_version: rows[0]!.version, outcome: "ACCEPTED" };
      },
      project: async (tx, accepted) => ({ listing_id: listingId, version: accepted.result_version, photos: await this.photosOf(tx, listingId) }),
    }, input.idempotency_key, input);
    return result.current;
  }

  async sweepStaging(limit = 100): Promise<{ inspected: number; deleted: number }> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new Error("VALIDATION");
    const rows = await this.db.$transaction(async (tx) => {
      await this.authorize(tx);
      return tx.$queryRawUnsafe<{ id: string; listing_id: string; finalized_at: Date | null }[]>(
        `SELECT p.id,p.listing_id,p.finalized_at FROM "ListingPhoto" p JOIN "Listing" l ON l.id=p.listing_id
         WHERE l.seller_id=$1::uuid AND (
           p.finalized_at IS NOT NULL OR p.upload_token_consumed_at IS NOT NULL OR p.upload_revoked_at IS NOT NULL
           OR p.upload_token_expires_at IS NULL OR p.upload_token_expires_at<=clock_timestamp() OR l.status<>'ACTIVE'
         ) ORDER BY p.id LIMIT $2::int`,
        this.actor.user_id, limit,
      );
    }, { isolationLevel: "RepeatableRead" });
    let deleted = 0;
    for (const row of rows) {
      await this.deleteObject(this.stagingKey(row.listing_id, row.id));
      if (row.finalized_at === null) await this.deleteObject(this.finalKey(row.listing_id, row.id));
      deleted += 1;
    }
    return { inspected: rows.length, deleted };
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
