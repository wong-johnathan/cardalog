import "server-only";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { PrismaClient } from "../generated/prisma/client";
import { definiteRollbackCode, executeGuarded, isIdempotencyConflict } from "../transactions/kernel";
import type { LockPlan, Tx } from "../transactions/locks";
import { IdSchema } from "../../contracts/common";
import { GameSchema, type Condition, type Game } from "../../contracts/common";
import {
  BulkCommitRequestSchema, BulkPreviewRequestSchema, BulkStatusRequestSchema,
  ListingCloseRequestSchema, ListingCreateRequestSchema, ListingEditRequestSchema,
  type BulkCommitRequest, type BulkCommitResult, type BulkPreview,
  type BulkPreviewRequest, type BulkStatusRequest,
  type BulkStatusResult, type ListingCloseRequest, type ListingCreateRequest,
  type ListingEditRequest, type ListingPhoto, type PublicListing, type PublicPhoto, type SellerListing,
} from "../../contracts/listings";
import { referenceAdjustedPrice } from "./pricing";
import {
  APPROVED_TCGCSV_VARIANT_SQL, persistedReferencePolicy, selectReference,
  type QuoteRow, type ReferencePolicy,
} from "../inventory/valuation";

export const LISTING_COMMANDS = Object.freeze({
  create: "ListingCreate.v1",
  edit: "ListingEdit.v1",
  close: "ListingClose.v1",
} as const);

export type ListingsActor = Readonly<{ user_id: string; session_id: string }>;
export type Availability = Readonly<{
  owned: number;
  reserved: number;
  offered: number;
  available: number;
  condition_available: number;
  aggregate_available: number;
}>;

const TOKEN_TTL_MS = 15 * 60 * 1000;

type BulkToken = {
  owner: string; expires: number; kind: "BULK";
  rows: { row_index: number; variant_id: string; condition: Condition; quantity: number; pricing_mode: "FLAT" | "REFERENCE"; unit_price_cents: string; status: "READY" | "DUPLICATE" | "UNPRICED" | "UNAVAILABLE" | "NON_USD" }[];
};

type ListingRow = {
  id: string; seller_id: string; variant_id: string; condition: Condition; quantity: number;
  unit_price_cents: string; currency: string; location: string | null; note: string | null;
  status: string; version: number;
};

export class ListingsService {
  constructor(
    private readonly db: PrismaClient,
    private readonly actor: ListingsActor,
    private readonly key: Buffer,
    private readonly policy?: ReferencePolicy,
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

  // Verified-seller gate (server-derived, read under the owner lock): a verified
  // identity is required to sell. Google-linked accounts are verified by Google;
  // password accounts by having consumed their VERIFY token.
  private async requireVerifiedSeller(tx: Tx) {
    const [row] = await tx.$queryRawUnsafe<{ verified: boolean }[]>(
      'SELECT (u.google_sub IS NOT NULL OR EXISTS(SELECT 1 FROM "AuthToken" t WHERE t.user_id=u.id AND t.kind=\'VERIFY\' AND t.consumed_at IS NOT NULL)) verified FROM "User" u WHERE u.id=$1::uuid',
      this.actor.user_id,
    );
    // Keep the public contract as a plain domain error. Next's production
    // server can duplicate Error subclasses across route chunks; relying on a
    // class identity here caused this denial to degrade to generic FORBIDDEN.
    if (!row || !row.verified) throw new Error("VERIFICATION_REQUIRED");
  }

  // owned - reserved - offered = available, exact condition scope (DATA_DESIGN §3),
  // capped by the aggregate keep floor: a variant-level keep target limits the
  // total surplus sellable across conditions (AC-024 "spare and availability").
  private async availability(tx: Tx, variant: string, condition: Condition): Promise<Availability> {
    const [ownedRow] = await tx.$queryRawUnsafe<{ n: number }[]>(
      'SELECT coalesce(sum(quantity),0)::int n FROM "Lot" WHERE user_id=$1::uuid AND variant_id=$2::uuid AND condition=$3::"Condition"',
      this.actor.user_id, variant, condition,
    );
    const [reservedRow] = await tx.$queryRawUnsafe<{ n: number }[]>(
      'SELECT coalesce(sum(a.quantity),0)::int n FROM "ReservationAllocation" a JOIN "Reservation" r ON r.id=a.reservation_id AND r.current_revision_id=a.revision_id WHERE r.seller_id=$1::uuid AND r.variant_id=$2::uuid AND r.condition=$3::"Condition" AND r.status IN (\'PENDING\',\'PROCESSING\')',
      this.actor.user_id, variant, condition,
    );
    const [offeredRow] = await tx.$queryRawUnsafe<{ n: number }[]>(
      'SELECT coalesce(sum(quantity),0)::int n FROM "Listing" WHERE seller_id=$1::uuid AND variant_id=$2::uuid AND condition=$3::"Condition" AND status=\'ACTIVE\'',
      this.actor.user_id, variant, condition,
    );
    const owned = ownedRow?.n ?? 0;
    const reserved = reservedRow?.n ?? 0;
    const offered = offeredRow?.n ?? 0;
    // Variant-level keep target (override > per-game default > finish default).
    const [keepRow] = await tx.$queryRawUnsafe<{ keep: number }[]>(
      'SELECT COALESCE(k.keep, p.keep_default, CASE WHEN v.finish=\'NORMAL\' THEN 4 ELSE 1 END) keep FROM "Variant" v JOIN "Printing" pr ON pr.id=v.printing_id JOIN "Card" ca ON ca.id=pr.card_id LEFT JOIN "KeepOverride" k ON k.user_id=$1::uuid AND k.variant_id=v.id LEFT JOIN "VariantPolicy" p ON p.user_id=$1::uuid AND p.game_code=ca.game_code WHERE v.id=$2::uuid',
      this.actor.user_id, variant,
    );
    const keep = keepRow?.keep ?? 0;
    const [totalRow] = await tx.$queryRawUnsafe<{ n: number }[]>(
      'SELECT coalesce(sum(quantity),0)::int n FROM "Lot" WHERE user_id=$1::uuid AND variant_id=$2::uuid',
      this.actor.user_id, variant,
    );
    const [totalOfferedRow] = await tx.$queryRawUnsafe<{ n: number }[]>(
      'SELECT coalesce(sum(quantity),0)::int n FROM "Listing" WHERE seller_id=$1::uuid AND variant_id=$2::uuid AND status=\'ACTIVE\'',
      this.actor.user_id, variant,
    );
    const [totalReservedRow] = await tx.$queryRawUnsafe<{ n: number }[]>(
      'SELECT coalesce(sum(a.quantity),0)::int n FROM "ReservationAllocation" a JOIN "Reservation" r ON r.id=a.reservation_id AND r.current_revision_id=a.revision_id WHERE r.seller_id=$1::uuid AND r.variant_id=$2::uuid AND r.status IN (\'PENDING\',\'PROCESSING\')',
      this.actor.user_id, variant,
    );
    const totalOwned = totalRow?.n ?? 0;
    const totalOffered = totalOfferedRow?.n ?? 0;
    const totalReserved = totalReservedRow?.n ?? 0;
    const conditionAvailable = Math.max(0, owned - reserved - offered);
    const aggregateAvailable = Math.max(0, Math.min(totalOwned - keep - totalOffered, totalOwned - totalReserved - totalOffered));
    const available = Math.min(conditionAvailable, aggregateAvailable);
    return { owned, reserved, offered, available, condition_available: conditionAvailable, aggregate_available: aggregateAvailable };
  }

  private plan(variant: string, listingIds: string[]): LockPlan {
    return { kind: "OWNER", owner: this.actor.user_id, variant, listing_ids: listingIds, reservation_ids: [], lot_ids: [] };
  }

  private async stockVersion(tx: Tx, variant: string): Promise<number> {
    const [row] = await tx.$queryRawUnsafe<{ version: number }[]>('SELECT version FROM "StockVersion" WHERE user_id=$1::uuid AND variant_id=$2::uuid', this.actor.user_id, variant);
    return row?.version ?? 0;
  }

  // --- Create -------------------------------------------------------------------
  async create(raw: ListingCreateRequest) {
    const input = ListingCreateRequestSchema.parse(raw);
    return executeGuarded(this.db, {
      command: LISTING_COMMANDS.create,
      schema: ListingCreateRequestSchema,
      identity: { kind: "USER", ...this.actor },
      discover: async () => this.plan(input.variant_id, []),
      authorize: (tx) => this.authorize(tx),
      validateNew: async (tx) => {
        await this.requireVerifiedSeller(tx);
        if ((await this.stockVersion(tx, input.variant_id)) !== input.expected_stock_version) throw new Error("PREVIEW_STALE");
        const a = await this.availability(tx, input.variant_id, input.condition);
        if (input.quantity > a.available) throw new Error("STOCK_PROTECTED");
      },
      mutate: async (tx, id) => {
        await tx.$executeRawUnsafe(
          'INSERT INTO "Listing"(id,seller_id,variant_id,condition,quantity,unit_price_cents,currency,location,note,status,version) VALUES ($1::uuid,$2::uuid,$3::uuid,$4::"Condition",$5::int,$6::bigint,\'USD\',$7,$8,\'ACTIVE\',0)',
          id, this.actor.user_id, input.variant_id, input.condition, input.quantity, input.unit_price_cents, input.location ?? null, input.note ?? null,
        );
        await tx.$executeRawUnsafe('UPDATE "StockVersion" SET version=version+1 WHERE user_id=$1::uuid AND variant_id=$2::uuid', this.actor.user_id, input.variant_id);
        return { resource_kind: "Listing", resource_id: id, result_version: 0, outcome: "ACCEPTED" };
      },
      project: (tx, accepted) => this.projectSeller(tx, accepted.resource_id),
    }, input.idempotency_key, input);
  }

  // --- Edit ---------------------------------------------------------------------
  async edit(raw: ListingEditRequest) {
    const input = ListingEditRequestSchema.parse(raw);
    return executeGuarded(this.db, {
      command: LISTING_COMMANDS.edit,
      schema: ListingEditRequestSchema,
      identity: { kind: "USER", ...this.actor },
      discover: () => this.planForListing(input.listing_id),
      authorize: (tx) => this.authorize(tx),
      validateNew: async (tx) => {
        await this.requireVerifiedSeller(tx);
        const listing = await this.requireActiveListing(tx, input.listing_id);
        if (listing.version !== input.expected_version) throw new Error("PREVIEW_STALE");
        if (input.quantity > listing.quantity) {
          const a = await this.availability(tx, listing.variant_id, listing.condition);
          // Release this listing's own offer first, then re-check the remainder.
          if (input.quantity > a.available + listing.quantity) throw new Error("STOCK_PROTECTED");
        }
      },
      mutate: async (tx) => {
        const rows = await tx.$queryRawUnsafe<{ version: number; variant_id: string }[]>(
          'UPDATE "Listing" SET quantity=$1::int,unit_price_cents=$2::bigint,location=$3,note=$4,version=version+1 WHERE id=$5::uuid AND seller_id=$6::uuid AND status=\'ACTIVE\' RETURNING version,variant_id',
          input.quantity, input.unit_price_cents, input.location ?? null, input.note ?? null, input.listing_id, this.actor.user_id,
        );
        if (!rows.length) throw new Error("NOT_FOUND");
        await tx.$executeRawUnsafe('UPDATE "StockVersion" SET version=version+1 WHERE user_id=$1::uuid AND variant_id=$2::uuid', this.actor.user_id, rows[0]!.variant_id);
        return { resource_kind: "Listing", resource_id: input.listing_id, result_version: rows[0]!.version, outcome: "ACCEPTED" };
      },
      project: (tx, accepted) => this.projectSeller(tx, accepted.resource_id),
    }, input.idempotency_key, input);
  }

  // --- Close --------------------------------------------------------------------
  async close(raw: ListingCloseRequest) {
    const input = ListingCloseRequestSchema.parse(raw);
    return executeGuarded(this.db, {
      command: LISTING_COMMANDS.close,
      schema: ListingCloseRequestSchema,
      identity: { kind: "USER", ...this.actor },
      discover: () => this.planForListing(input.listing_id),
      authorize: (tx) => this.authorize(tx),
      validateNew: async (tx) => {
        await this.requireVerifiedSeller(tx);
        const listing = await this.requireActiveListing(tx, input.listing_id);
        if (listing.version !== input.expected_version) throw new Error("PREVIEW_STALE");
      },
      mutate: async (tx) => {
        const rows = await tx.$queryRawUnsafe<{ version: number; variant_id: string }[]>(
          'UPDATE "Listing" SET quantity=0,status=\'CLOSED\',version=version+1 WHERE id=$1::uuid AND seller_id=$2::uuid AND status=\'ACTIVE\' RETURNING version,variant_id',
          input.listing_id, this.actor.user_id,
        );
        if (!rows.length) throw new Error("NOT_FOUND");
        // Withdrawal invalidates every outstanding upload capability for the
        // listing: any presign issued before this close is refused at finalize.
        await tx.$executeRawUnsafe(
          'UPDATE "ListingPhoto" SET upload_revoked_at=clock_timestamp() WHERE listing_id=$1::uuid AND finalized_at IS NULL AND upload_revoked_at IS NULL',
          input.listing_id,
        );
        await tx.$executeRawUnsafe('UPDATE "StockVersion" SET version=version+1 WHERE user_id=$1::uuid AND variant_id=$2::uuid', this.actor.user_id, rows[0]!.variant_id);
        return { resource_kind: "Listing", resource_id: input.listing_id, result_version: rows[0]!.version, outcome: "ACCEPTED" };
      },
      project: (tx, accepted) => this.projectSeller(tx, accepted.resource_id),
    }, input.idempotency_key, input);
  }

  private async planForListing(listingId: string): Promise<LockPlan> {
    const [listing] = await this.db.$queryRawUnsafe<{ variant_id: string }[]>(
      'SELECT variant_id FROM "Listing" WHERE id=$1::uuid AND seller_id=$2::uuid', listingId, this.actor.user_id,
    );
    if (!listing) throw new Error("NOT_FOUND");
    return this.plan(listing.variant_id, [listingId]);
  }

  private async requireActiveListing(tx: Tx, listingId: string): Promise<{ variant_id: string; condition: Condition; quantity: number; version: number }> {
    const [listing] = await tx.$queryRawUnsafe<{ variant_id: string; condition: Condition; quantity: number; version: number }[]>(
      'SELECT variant_id,condition,quantity,version FROM "Listing" WHERE id=$1::uuid AND seller_id=$2::uuid', listingId, this.actor.user_id,
    );
    if (!listing) throw new Error("NOT_FOUND");
    return listing;
  }

  // --- Read models --------------------------------------------------------------
  async readSeller(listingId: string): Promise<SellerListing>;
  async readSeller(): Promise<SellerListing[]>;
  async readSeller(listingId?: string): Promise<SellerListing | SellerListing[]> {
    if (listingId !== undefined) {
      IdSchema.parse(listingId);
      return this.db.$transaction(async (tx) => {
        await this.authorize(tx);
        return this.projectSeller(tx, listingId);
      }, { isolationLevel: "RepeatableRead" });
    }
    return this.db.$transaction(async (tx) => {
      await this.authorize(tx);
      const ids = await tx.$queryRawUnsafe<{ id: string }[]>('SELECT id FROM "Listing" WHERE seller_id=$1::uuid ORDER BY id', this.actor.user_id);
      const out: SellerListing[] = [];
      for (const { id } of ids) out.push(await this.projectSeller(tx, id));
      return out;
    }, { isolationLevel: "RepeatableRead" });
  }

  async readSellerForGame(game: Game): Promise<SellerListing[]> {
    const scopedGame = GameSchema.parse(game);
    return this.db.$transaction(async (tx) => {
      await this.authorize(tx);
      const ids = await tx.$queryRawUnsafe<{ id: string }[]>(
        'SELECT l.id FROM "Listing" l JOIN "Variant" v ON v.id=l.variant_id JOIN "Printing" p ON p.id=v.printing_id JOIN "Card" c ON c.id=p.card_id WHERE l.seller_id=$1::uuid AND c.game_code=$2::"GameCode" ORDER BY l.id',
        this.actor.user_id, scopedGame);
      const out: SellerListing[] = [];
      for (const { id } of ids) out.push(await this.projectSeller(tx, id));
      return out;
    }, { isolationLevel: "RepeatableRead" });
  }

  async readPublic(listingId: string): Promise<PublicListing> {
    IdSchema.parse(listingId);
    return this.db.$transaction(async (tx) => this.projectPublic(tx, listingId), { isolationLevel: "RepeatableRead" });
  }

  private async photosOf(tx: Tx, listingId: string): Promise<ListingPhoto[]> {
    const rows = await tx.$queryRawUnsafe<{ id: string; position: number; label: string }[]>(
      'SELECT id,position,label FROM "ListingPhoto" WHERE listing_id=$1::uuid AND finalized_at IS NOT NULL ORDER BY position', listingId,
    );
    return rows.map((r) => ({ photo_id: r.id, image_url: `/api/photos/${r.id}`, position: r.position, label: r.label }));
  }

  // Public photo projection: never exposes the storage key. Only finalized rows.
  private async publicPhotosOf(tx: Tx, listingId: string): Promise<PublicPhoto[]> {
    const rows = await tx.$queryRawUnsafe<{ id: string; position: number; label: string }[]>(
      'SELECT id,position,label FROM "ListingPhoto" WHERE listing_id=$1::uuid AND finalized_at IS NOT NULL ORDER BY position', listingId,
    );
    return rows.map((r) => ({ photo_id: r.id, image_url: `/api/photos/${r.id}`, position: r.position, label: r.label }));
  }

  private async projectSeller(tx: Tx, listingId: string): Promise<SellerListing> {
    const [l] = await tx.$queryRawUnsafe<ListingRow[]>(
      'SELECT id,seller_id,variant_id,condition,quantity,unit_price_cents::text,currency,location,note,status,version FROM "Listing" WHERE id=$1::uuid AND seller_id=$2::uuid',
      listingId, this.actor.user_id,
    );
    if (!l) throw new Error("NOT_FOUND");
    const a = await this.availability(tx, l.variant_id, l.condition);
    const photos = await this.photosOf(tx, listingId);
    return {
      listing_id: l.id, seller_id: l.seller_id, variant_id: l.variant_id, condition: l.condition,
      quantity: l.quantity, unit_price: { amount_cents: l.unit_price_cents, currency: "USD" },
      location: l.location, note: l.note, status: l.status as "ACTIVE" | "CLOSED", version: l.version,
      photos, owned: a.owned, reserved: a.reserved, offered: a.offered, available: a.available,
    };
  }

  private async projectPublic(tx: Tx, listingId: string): Promise<PublicListing> {
    const [l] = await tx.$queryRawUnsafe<ListingRow[]>(
      'SELECT id,seller_id,variant_id,condition,quantity,unit_price_cents::text,currency,location,note,status,version FROM "Listing" WHERE id=$1::uuid',
      listingId,
    );
    if (!l) throw new Error("NOT_FOUND");
    const photos = await this.publicPhotosOf(tx, listingId);
    return {
      listing_id: l.id, seller_id: l.seller_id, variant_id: l.variant_id, condition: l.condition,
      quantity: l.quantity, unit_price: { amount_cents: l.unit_price_cents, currency: "USD" },
      location: l.location, note: l.note, status: l.status as "ACTIVE" | "CLOSED", version: l.version,
      photos,
    };
  }

  // --- Bulk preview -------------------------------------------------------------
  async bulkPreview(raw: BulkPreviewRequest): Promise<BulkPreview> {
    const input = BulkPreviewRequestSchema.parse(raw);
    return this.db.$transaction(async (tx) => {
      await this.authorize(tx);
      const seen = new Set<string>();
      const allocated = new Map<string, number>();
      const rows: BulkToken["rows"] = [];
      for (let i = 0; i < input.rows.length; i++) {
        const row = input.rows[i]!;
        const key = `${row.variant_id}:${row.condition}`;
        const duplicate = seen.has(key);
        seen.add(key);
        const base = {
          row_index: i, variant_id: row.variant_id, condition: row.condition, quantity: row.quantity,
          pricing_mode: row.pricing_mode, unit_price_cents: "", status: "READY" as BulkToken["rows"][number]["status"],
        };
        if (duplicate) { rows.push({ ...base, status: "DUPLICATE" }); continue; }
        const stock = await this.stockVersion(tx, row.variant_id);
        if (stock !== input.expected_stock_versions[row.variant_id]) { rows.push({ ...base, status: "UNAVAILABLE" }); continue; }
        const a = await this.availability(tx, row.variant_id, row.condition);
        const remaining = Math.min(a.condition_available, a.aggregate_available - (allocated.get(row.variant_id) ?? 0));
        if (row.quantity > remaining) { rows.push({ ...base, status: "UNAVAILABLE" }); continue; }
        if (row.pricing_mode === "FLAT") {
          rows.push({ ...base, unit_price_cents: row.unit_price_cents, status: "READY" });
          allocated.set(row.variant_id, (allocated.get(row.variant_id) ?? 0) + row.quantity);
        } else {
          const reference = await this.referenceFor(tx, row.variant_id);
          if (!reference || reference.value_cents === null) { rows.push({ ...base, status: "UNPRICED" }); continue; }
          if (reference.currency !== "USD") { rows.push({ ...base, status: "NON_USD" }); continue; }
          if (reference.freshness === "STALE" && !row.accept_stale) { rows.push({ ...base, status: "UNPRICED" }); continue; }
          rows.push({ ...base, unit_price_cents: referenceAdjustedPrice(reference.value_cents, row.adjustment_bps, row.floor_cents), status: "READY" });
          allocated.set(row.variant_id, (allocated.get(row.variant_id) ?? 0) + row.quantity);
        }
      }
      const expires = Date.now() + TOKEN_TTL_MS;
      const token: BulkToken = { kind: "BULK", owner: this.actor.user_id, expires, rows };
      return { rows: rows.map((r) => ({ row_index: r.row_index, variant_id: r.variant_id, condition: r.condition, quantity: r.quantity, pricing_mode: r.pricing_mode, unit_price_cents: r.unit_price_cents, status: r.status, reason: null })), preview_token: this.sign(token), expires_at: new Date(expires).toISOString() };
    }, { isolationLevel: "RepeatableRead" });
  }

  private async referenceFor(tx: Tx, variantId: string): Promise<{ value_cents: string | null; currency: string; freshness: "CURRENT" | "STALE" } | null> {
    const approved = this.policy === undefined ? APPROVED_TCGCSV_VARIANT_SQL : "false";
    const [v] = await tx.$queryRawUnsafe<{ game_code: string; finish: string; approved: boolean }[]>(
      `SELECT c.game_code,v.finish,${approved} AS approved FROM "Variant" v JOIN "Printing" p ON p.id=v.printing_id JOIN "Card" c ON c.id=p.card_id WHERE v.id=$1::uuid`, variantId,
    );
    if (!v || (this.policy === undefined && !v.approved)) return null;
    const rows = await tx.$queryRawUnsafe<QuoteRow[]>(
      `SELECT source,currency,quote_type,source_scope,value_cents::text,to_char(as_of AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as_of FROM "PricePoint" WHERE variant_id=$1::uuid${this.policy === undefined ? " AND source='TCGCSV' AND currency='USD' AND quote_type='MARKET' AND source_scope='FINISH'" : ""}`, variantId,
    );
    const [nowRow] = await tx.$queryRawUnsafe<{ now: string }[]>(`SELECT to_char(transaction_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') now`);
    const { reference } = selectReference(v.game_code, v.finish, rows, nowRow!.now, this.policy ?? persistedReferencePolicy(v.approved));
    if (!reference || reference.value_cents === null) return null;
    return { value_cents: reference.value_cents, currency: reference.currency, freshness: reference.freshness };
  }

  // --- Bulk commit --------------------------------------------------------------
  async bulkCommit(raw: BulkCommitRequest): Promise<BulkCommitResult> {
    const input = BulkCommitRequestSchema.parse(raw);
    const token = this.verify<BulkToken>(input.preview_token, "BULK");
    if (token.expires <= Date.now()) throw new Error("PREVIEW_EXPIRED");
    const rows: BulkCommitResult["rows"] = [];
    for (const row of token.rows) {
      if (row.status !== "READY") {
        rows.push({ row_index: row.row_index, variant_id: row.variant_id, condition: row.condition, outcome: "SKIPPED", listing_id: null, receipt_id: null, error_code: row.status });
        continue;
      }
      const rowKey = this.rowKey(input.idempotency_key, row);
      try {
        const result = await this.createListing(row, rowKey);
        rows.push({ row_index: row.row_index, variant_id: row.variant_id, condition: row.condition, outcome: "CREATED", listing_id: result.accepted.resource_id, receipt_id: result.receipt_id, error_code: null });
      } catch (error) {
        const rollbackCode = definiteRollbackCode(error);
        if (isIdempotencyConflict(error)) {
          rows.push({ row_index: row.row_index, variant_id: row.variant_id, condition: row.condition, outcome: "FAILED", listing_id: null, receipt_id: null, error_code: "IDEMPOTENCY_CONFLICT" });
        } else if (rollbackCode === "FORBIDDEN" || rollbackCode === "STOCK_PROTECTED" || rollbackCode === "PREVIEW_STALE" || rollbackCode === "PREVIEW_EXPIRED") {
          rows.push({ row_index: row.row_index, variant_id: row.variant_id, condition: row.condition, outcome: "FAILED", listing_id: null, receipt_id: null, error_code: rollbackCode });
        } else {
          const receipt = await this.findBulkReceipt(rowKey).catch(() => null);
          rows.push(receipt
            ? { row_index: row.row_index, variant_id: row.variant_id, condition: row.condition, outcome: "CREATED", listing_id: receipt.resource_id, receipt_id: receipt.id, error_code: null }
            : { row_index: row.row_index, variant_id: row.variant_id, condition: row.condition, outcome: "UNKNOWN", listing_id: null, receipt_id: null, error_code: "NOT_COMMITTED_YET" });
        }
      }
    }
    return { rows };
  }

  private createListing(row: BulkToken["rows"][number], rowKey: string) {
    const input: ListingCreateRequest = {
      variant_id: row.variant_id, condition: row.condition, quantity: row.quantity,
      unit_price_cents: row.unit_price_cents, expected_stock_version: 0, idempotency_key: rowKey,
    };
    // Bulk rows were previewed against their stock versions; a stale version is
    // re-derived here from the token only for price/identity, not for the CAS.
    // The per-row guarded create re-checks availability under its own lock and
    // recovers an already-committed receipt for the same derived key.
    return this.createGuarded(input, rowKey, row.variant_id, row.condition);
  }

  private async createGuarded(input: ListingCreateRequest, rowKey: string, variant: string, condition: Condition) {
    return executeGuarded(this.db, {
      command: LISTING_COMMANDS.create,
      schema: ListingCreateRequestSchema,
      identity: { kind: "USER", ...this.actor },
      discover: async () => this.plan(variant, []),
      authorize: (tx) => this.authorize(tx),
      validateNew: async (tx) => {
        await this.requireVerifiedSeller(tx);
        const a = await this.availability(tx, variant, condition);
        if (input.quantity > a.available) throw new Error("STOCK_PROTECTED");
      },
      mutate: async (tx, id) => {
        await tx.$executeRawUnsafe(
          'INSERT INTO "Listing"(id,seller_id,variant_id,condition,quantity,unit_price_cents,currency,location,note,status,version) VALUES ($1::uuid,$2::uuid,$3::uuid,$4::"Condition",$5::int,$6::bigint,\'USD\',NULL,NULL,\'ACTIVE\',0)',
          id, this.actor.user_id, variant, condition, input.quantity, input.unit_price_cents,
        );
        await tx.$executeRawUnsafe('UPDATE "StockVersion" SET version=version+1 WHERE user_id=$1::uuid AND variant_id=$2::uuid', this.actor.user_id, variant);
        return { resource_kind: "Listing", resource_id: id, result_version: 0, outcome: "ACCEPTED" };
      },
      project: (tx, accepted) => this.projectSeller(tx, accepted.resource_id),
    }, rowKey, input);
  }

  private rowKey(sessionKey: string, row: BulkToken["rows"][number]): string {
    const hash = createHash("sha256")
      .update(`${sessionKey}|${row.row_index}|${row.variant_id}|${row.condition}|${row.quantity}|${row.unit_price_cents}`)
      .digest("hex");
    return hash;
  }

  private async findBulkReceipt(rowKey: string): Promise<{ id: string; resource_id: string } | null> {
    return this.db.$transaction(async (tx) => {
      await this.authorize(tx);
      const rows = await tx.$queryRawUnsafe<{ id: string; resource_id: string }[]>(
        'SELECT r.id,r.resource_id FROM "MutationReceipt" r JOIN "MutationPrincipal" p ON p.id=r.principal_id WHERE p.user_id=$1::uuid AND r.command=$2 AND r.client_key=$3',
        this.actor.user_id, LISTING_COMMANDS.create, rowKey,
      );
      return rows[0] ?? null;
    }, { isolationLevel: "RepeatableRead" });
  }

  // --- Bulk status (recovery-only reconciliation) -------------------------------
  async bulkStatus(raw: BulkStatusRequest): Promise<BulkStatusResult> {
    const input = BulkStatusRequestSchema.parse(raw);
    const token = this.verify<BulkToken>(input.preview_token, "BULK");
    if (token.expires <= Date.now()) throw new Error("PREVIEW_EXPIRED");
    return this.db.$transaction(async (tx) => {
      await this.authorize(tx);
      const rows: BulkStatusResult["rows"] = [];
      for (const row of token.rows) {
        if (row.status !== "READY") {
          rows.push({ row_index: row.row_index, variant_id: row.variant_id, condition: row.condition, outcome: "SKIPPED", listing_id: null, receipt_id: null, error_code: row.status });
          continue;
        }
        const rowKey = this.rowKey(input.idempotency_key, row);
        const [receipt] = await tx.$queryRawUnsafe<{ id: string; resource_id: string }[]>(
          'SELECT r.id,r.resource_id FROM "MutationReceipt" r JOIN "MutationPrincipal" p ON p.id=r.principal_id WHERE p.user_id=$1::uuid AND r.command=$2 AND r.client_key=$3',
          this.actor.user_id, LISTING_COMMANDS.create, rowKey,
        );
        if (receipt) {
          rows.push({ row_index: row.row_index, variant_id: row.variant_id, condition: row.condition, outcome: "CREATED", listing_id: receipt.resource_id, receipt_id: receipt.id, error_code: null });
        } else {
          rows.push({ row_index: row.row_index, variant_id: row.variant_id, condition: row.condition, outcome: "UNKNOWN", listing_id: null, receipt_id: null, error_code: "NOT_COMMITTED_YET" });
        }
      }
      return { rows };
    }, { isolationLevel: "RepeatableRead" });
  }

  // --- HMAC token signing -------------------------------------------------------
  private sign(token: BulkToken): string {
    const payload = Buffer.from(JSON.stringify(token)).toString("base64url");
    return `${payload}.${createHmac("sha256", this.key).update(payload).digest("base64url")}`;
  }
  private verify<T extends BulkToken>(token: string, kind: string): T {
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
