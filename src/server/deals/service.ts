import "server-only";
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { z } from "zod";
import type { PrismaClient } from "../generated/prisma/client";
import { executeGuarded } from "../transactions/kernel";
import type { LockPlan, Tx } from "../transactions/locks";
import { IdSchema, canonicalPayload } from "../../contracts/common";
import type { Condition, Cost } from "../../contracts/common";
import {
  AdjustPreviewRequestSchema, AdjustRequestSchema, CancelRequestSchema, BuyerStatusSchema, SellerStatusSchema,
  type BuyerStatus, type SellerStatus,
  ConfirmRequestSchema, CostCorrectionPreviewRequestSchema, CostCorrectionRequestSchema,
  FinancialCorrectionRequestSchema, ReservePreviewRequestSchema, ReserveRequestSchema,
  type AdjustPreview, type AdjustPreviewRequest, type AffectedReservation, type BuyerReservation,
  type CancelRequest, type ConfirmRequest, type CostCorrectionPreview, type CostCorrectionPreviewRequest,
  type CostCorrectionRequest, type CostCorrectionResult, type FinancialCorrectionRequest,
  type FinancialCorrectionResult, type ReservePreview,
  type ReservePreviewRequest, type ReserveRequest, type SellerReservation,
} from "../../contracts/deals";

// Command registry shared with the B9 provisioner and the DB acceptance tests.
export const DEAL_COMMANDS = Object.freeze({
  reserve: "DealReserve.v1",
  confirm: "DealConfirm.v1",
  cancel: "DealCancel.v1",
  adjust: "DealAdjust.v1",
  costCorrection: "DealCostCorrection.v1",
  financialCorrection: "DealFinancialCorrection.v1",
  dueTransfer: "DueTransfer.v1",
} as const);

export type DealsActor = Readonly<{ user_id: string; session_id: string }>;

const TOKEN_TTL_MS = 15 * 60 * 1000;
const DUE_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

type AllocationLine = Readonly<{
  lot_id: string; ordinal: number; quantity: number;
  source_unit_cost_cents: string | null; cost_provenance: "UNKNOWN" | "RECORDED_ZERO" | "RECORDED";
  effective_unit_cost_cents: string; defaulted: boolean; lot_cost_version: number; lot_version: number;
}>;
type SignedToken = { owner: string; expires: number };
type ReserveToken = SignedToken & {
  kind: "RESERVE"; listing_id: string; buyer: string; variant_id: string; condition: Condition;
  quantity: number; agreed_unit_price_cents: string; stock_version: number; listing_version: number;
  reservation_id: string; revision_id: string; effective_cost_total_cents: string;
  recorded_quantity: number; defaulted_quantity: number; allocations: AllocationLine[];
};
type AdjustToken = SignedToken & {
  kind: "ADJUST"; reservation_id: string; variant_id: string; condition: Condition;
  quantity: number; stock_version: number; reservation_version: number;
  effective_cost_total_cents: string; recorded_quantity: number; defaulted_quantity: number;
  allocations: AllocationLine[];
};
type CostToken = SignedToken & {
  kind: "COST"; lot_id: string; variant_id: string; cost: Cost; reason: string;
  stock_version: number;
  affected: AffectedReservation[];
};

type LotRow = { id: string; quantity: number; unit_cost_cents: string | null; cost_provenance: "UNKNOWN" | "RECORDED_ZERO" | "RECORDED"; cost_version: number; version: number };
type PinnedLot = LotRow & { pinned: number };

const effective = (cost: string | null) => cost ?? "0";

function costOf(cents: string | null, provenance: "UNKNOWN" | "RECORDED_ZERO" | "RECORDED"): Cost {
  return cents === null
    ? { unit_cost: null, cost_provenance: "UNKNOWN" }
    : { unit_cost: { amount_cents: cents, currency: "USD" }, cost_provenance: provenance as "RECORDED" | "RECORDED_ZERO" };
}

export class DealsService {
  constructor(
    private readonly db: PrismaClient,
    private readonly actor: DealsActor,
    private readonly key: Buffer,
  ) {
    if (key.length < 32) throw new Error("DEALS_KEY_REQUIRED");
  }

  private async authorize(tx: Tx) {
    const rows = await tx.$queryRawUnsafe<{ id: string }[]>(
      'SELECT s.id FROM "Session" s JOIN "User" u ON u.id=s.user_id WHERE s.id=$1::uuid AND s.user_id=$2::uuid AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp() AND u.disabled_at IS NULL',
      this.actor.session_id, this.actor.user_id,
    );
    if (!rows.length) throw new Error("FORBIDDEN");
  }

  // --- FIFO allocation (exact seal-deal_v1 canonical algorithm) -------------
  private async fifoAllocate(tx: Tx, variant: string, condition: Condition, quantity: number): Promise<AllocationLine[]> {
    const lots = await tx.$queryRawUnsafe<PinnedLot[]>(
      `SELECT l.id,l.quantity,l.unit_cost_cents::text unit_cost_cents,l.cost_provenance,l.cost_version,l.version,
        coalesce((SELECT sum(p.quantity) FROM "ReservationAllocation" p JOIN "Reservation" r ON r.id=p.reservation_id AND r.current_revision_id=p.revision_id
          WHERE p.lot_id=l.id AND r.status IN ('PENDING','PROCESSING')),0)::int pinned
       FROM "Lot" l WHERE l.user_id=$1::uuid AND l.variant_id=$2::uuid AND l.condition=$3::"Condition" AND l.quantity>0
       ORDER BY l.acquired_at,l.fifo_tie_id,l.id`,
      this.actor.user_id, variant, condition,
    );
    const lines: AllocationLine[] = [];
    let remaining = quantity;
    let ordinal = 1;
    for (const lot of lots) {
      const free = lot.quantity - lot.pinned;
      if (free <= 0) continue;
      const take = Math.min(remaining, free);
      if (take <= 0) break;
      lines.push({
        lot_id: lot.id, ordinal: ordinal++, quantity: take,
        source_unit_cost_cents: lot.unit_cost_cents, cost_provenance: lot.cost_provenance,
        effective_unit_cost_cents: effective(lot.unit_cost_cents), defaulted: lot.unit_cost_cents === null,
        lot_cost_version: lot.cost_version, lot_version: lot.version,
      });
      remaining -= take;
    }
    if (remaining > 0) throw new Error("STOCK_PROTECTED");
    return lines;
  }

  private totals(allocations: readonly AllocationLine[]) {
    let recorded = 0, defaulted = 0, total = 0n;
    for (const a of allocations) {
      total += BigInt(a.quantity) * BigInt(a.effective_unit_cost_cents);
      if (a.defaulted) defaulted += a.quantity; else recorded += a.quantity;
    }
    return { effective_cost_total_cents: total.toString(), recorded_quantity: recorded, defaulted_quantity: defaulted };
  }

  // --- Seller reserve preview -------------------------------------------------
  async previewReserve(raw: ReservePreviewRequest): Promise<ReservePreview> {
    const input = ReservePreviewRequestSchema.parse(raw);
    return this.db.$transaction(async (tx) => {
      await this.authorize(tx);
      const [listing] = await tx.$queryRawUnsafe<{ id: string; seller_id: string; variant_id: string; condition: Condition; quantity: number; unit_price_cents: string; version: number; status: string }[]>(
        'SELECT id,seller_id,variant_id,condition,quantity,unit_price_cents::text,version,status FROM "Listing" WHERE id=$1::uuid', input.listing_id,
      );
      if (!listing || listing.seller_id !== this.actor.user_id) throw new Error("NOT_FOUND");
      if (listing.status !== "ACTIVE" || listing.version !== input.expected_listing_version || listing.unit_price_cents !== input.agreed_unit_price_cents) throw new Error("PREVIEW_STALE");
      if(input.quantity>listing.quantity)throw new Error("STOCK_PROTECTED");
      const [buyer] = await tx.$queryRawUnsafe<{ id: string }[]>('SELECT id FROM "User" WHERE id=$1::uuid AND disabled_at IS NULL', input.buyer_id);
      if (!buyer || input.buyer_id === this.actor.user_id) throw new Error("VALIDATION");
      const [stock] = await tx.$queryRawUnsafe<{ version: number }[]>('SELECT version FROM "StockVersion" WHERE user_id=$1::uuid AND variant_id=$2::uuid', this.actor.user_id, listing.variant_id);
      if ((stock?.version ?? 0) !== input.expected_stock_version) throw new Error("PREVIEW_STALE");
      const allocations = await this.fifoAllocate(tx, listing.variant_id, listing.condition, input.quantity);
      const t = this.totals(allocations);
      const reservation_id = randomUUID();
      const revision_id = randomUUID();
      const expires = Date.now() + TOKEN_TTL_MS;
      const token: ReserveToken = {
        kind: "RESERVE", owner: this.actor.user_id, expires, listing_id: input.listing_id,
        buyer: input.buyer_id, variant_id: listing.variant_id, condition: listing.condition,
        quantity: input.quantity, agreed_unit_price_cents: listing.unit_price_cents,
        stock_version: stock?.version ?? 0, listing_version: listing.version,
        reservation_id, revision_id, ...t, allocations,
      };
      return {
        listing_id: input.listing_id, variant_id: listing.variant_id, condition: listing.condition,
        quantity: input.quantity, agreed_unit_price_cents: listing.unit_price_cents,
        stock_version: stock?.version ?? 0, listing_version: listing.version,
        effective_cost_total_cents: t.effective_cost_total_cents,
        recorded_quantity: t.recorded_quantity, defaulted_quantity: t.defaulted_quantity,
        allocations: allocations.map((a) => ({ lot_id: a.lot_id, condition: listing.condition, quantity: a.quantity, source_unit_cost_cents: a.source_unit_cost_cents, cost_provenance: a.cost_provenance, effective_unit_cost_cents: a.effective_unit_cost_cents, defaulted: a.defaulted, expected_lot_version: a.lot_version, expected_cost_version: a.lot_cost_version })),
        preview_token: this.sign(token), expires_at: new Date(expires).toISOString(),
      };
    }, { isolationLevel: "RepeatableRead" });
  }

  // --- Reserve (DEAL recipe) ---------------------------------------------------
  async reserve(raw: ReserveRequest) {
    const input = ReserveRequestSchema.parse(raw);
    const token = this.verify<ReserveToken>(input.preview_token, "RESERVE");
    return executeGuarded(this.db, {
      command: DEAL_COMMANDS.reserve, schema: ReserveRequestSchema,
      identity: { kind: "USER", ...this.actor },
      discover: async (): Promise<LockPlan> => ({ kind: "DEAL", seller: this.actor.user_id, buyer: token.buyer, variant: token.variant_id, listing_ids: [token.listing_id], reservation_ids: [token.reservation_id], lot_ids: token.allocations.map((a) => a.lot_id), new_revision_id: token.revision_id }),
      authorize: (tx) => this.authorize(tx),
      validateNew: async (tx) => {
        if (token.expires <= Date.now()) throw new Error("PREVIEW_EXPIRED");
        const [listing] = await tx.$queryRawUnsafe<{ version: number; unit_price_cents: string; status: string }[]>('SELECT version,unit_price_cents::text,status FROM "Listing" WHERE id=$1::uuid', token.listing_id);
        if (!listing || listing.status !== "ACTIVE" || listing.version !== token.listing_version || listing.unit_price_cents !== token.agreed_unit_price_cents) throw new Error("PREVIEW_STALE");
        const [stock] = await tx.$queryRawUnsafe<{ version: number }[]>('SELECT version FROM "StockVersion" WHERE user_id=$1::uuid AND variant_id=$2::uuid', this.actor.user_id, token.variant_id);
        if ((stock?.version ?? 0) !== token.stock_version) throw new Error("PREVIEW_STALE");
        const lots = await tx.$queryRawUnsafe<LotRow[]>('SELECT id,cost_version,version FROM "Lot" WHERE id=ANY($1::uuid[])', token.allocations.map((a) => a.lot_id));
        const byId = new Map(lots.map((l) => [l.id, l]));
        for (const a of token.allocations) {
          const lot = byId.get(a.lot_id);
          if (!lot || lot.cost_version !== a.lot_cost_version || lot.version !== a.lot_version) throw new Error("PREVIEW_STALE");
        }
      },
      mutate: async (tx, id) => {
        const soldAt = new Date();
        const dueAt = new Date(soldAt.getTime() + DUE_WINDOW_MS);
        await tx.$executeRawUnsafe('UPDATE "Listing" SET quantity=quantity-$1::int,version=version+1 WHERE id=$2::uuid', token.quantity, token.listing_id);
        await tx.$executeRawUnsafe(
          'INSERT INTO "Reservation"(id,listing_id,buyer_id,seller_id,variant_id,condition,quantity,agreed_unit_price_cents,status,sold_at,due_at,original_revision_id,current_revision_id,created_receipt_id) VALUES ($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6::"Condition",$7::int,$8::bigint,\'PENDING\',$9,$10,$11::uuid,$11::uuid,$12::uuid)',
          token.reservation_id, token.listing_id, token.buyer, this.actor.user_id, token.variant_id, token.condition, token.quantity, token.agreed_unit_price_cents, soldAt, dueAt, token.revision_id, id,
        );
        await tx.$executeRawUnsafe(
          'INSERT INTO "ReservationRevision"(id,reservation_id,revision_no,quantity,agreed_unit_price_cents,effective_cost_total_cents,recorded_quantity,defaulted_quantity,actor_id,cause) VALUES ($1::uuid,$2::uuid,1,$3::int,$4::bigint,$5::bigint,$6::int,$7::int,$8::uuid,\'RESERVE\')',
          token.revision_id, token.reservation_id, token.quantity, token.agreed_unit_price_cents, token.effective_cost_total_cents, token.recorded_quantity, token.defaulted_quantity, this.actor.user_id,
        );
        for (const a of token.allocations) {
          await tx.$executeRawUnsafe(
            'INSERT INTO "ReservationAllocation"(id,reservation_id,revision_id,lot_id,seller_id,variant_id,condition,ordinal,quantity,source_unit_cost_cents,cost_provenance,effective_unit_cost_cents,defaulted,lot_cost_version,lot_version_at_accept) VALUES ($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6::uuid,$7::"Condition",$8::int,$9::int,$10::bigint,$11::"CostProvenance",$12::bigint,$13,$14::int,$15::int)',
            randomUUID(), token.reservation_id, token.revision_id, a.lot_id, this.actor.user_id, token.variant_id, token.condition, a.ordinal, a.quantity, a.source_unit_cost_cents, a.cost_provenance, a.effective_unit_cost_cents, a.defaulted, a.lot_cost_version, a.lot_version,
          );
        }
        await tx.$executeRawUnsafe('UPDATE "StockVersion" SET version=version+1 WHERE user_id=$1::uuid AND variant_id=$2::uuid', this.actor.user_id, token.variant_id);
        await tx.$executeRawUnsafe('INSERT INTO "Outbox"(id,event_type,payload,effect_type,effect_id,event_ordinal,status,attempts) VALUES ($1::uuid,\'Reserved\',\'{}\',\'Reservation\',$2::uuid,0,\'PENDING\',0)', id, token.reservation_id);
        return { resource_kind: "Reservation", resource_id: token.reservation_id, result_version: 0, outcome: "ACCEPTED" };
      },
      project: (tx) => this.projectSellerReservation(tx, token.reservation_id),
    }, input.idempotency_key, input).catch((error:unknown)=>{
      if(error instanceof Error && error.message.includes("LOCK_PLAN_CHANGED"))throw new Error("PREVIEW_STALE",{cause:error});
      throw error;
    });
  }

  // --- Party cancellation (CANCEL recipe) --------------------------------------
  async cancel(raw: CancelRequest) {
    const input = CancelRequestSchema.parse(raw);
    return executeGuarded(this.db, {
      command: DEAL_COMMANDS.cancel, schema: CancelRequestSchema,
      identity: { kind: "USER", ...this.actor },
      discover: async (tx): Promise<LockPlan> => {
        const r = await this.readParties(tx, input.reservation_id);
        if (r.seller !== this.actor.user_id && r.buyer !== this.actor.user_id) throw new Error("FORBIDDEN");
        return { kind: "CANCEL", seller: r.seller, buyer: r.buyer, variant: r.variant, listing_ids: [r.listing], reservation_ids: [input.reservation_id], lot_ids: [] };
      },
      authorize: (tx) => this.authorize(tx),
      validateNew: async (tx) => {
        const [r] = await tx.$queryRawUnsafe<{ version: number }[]>('SELECT version FROM "Reservation" WHERE id=$1::uuid', input.reservation_id);
        if (!r) throw new Error("NOT_FOUND");
        if (r.version !== input.expected_version) throw new Error("DEAL_CHANGED");
      },
      mutate: async (tx, id) => {
        const parties = await this.readParties(tx, input.reservation_id);
        const rows = await tx.$queryRawUnsafe<{ version: number }[]>('UPDATE "Reservation" SET status=\'CANCELLED\',cancellation_reason=\'CANCELLED_BY_PARTY\',version=version+1 WHERE id=$1::uuid AND status=\'PENDING\' RETURNING version', input.reservation_id);
        if (!rows.length) throw new Error("DEAL_CHANGED");
        await tx.$executeRawUnsafe('UPDATE "StockVersion" SET version=version+1 WHERE user_id=$1::uuid AND variant_id=$2::uuid', parties.seller, parties.variant);
        await tx.$executeRawUnsafe('INSERT INTO "Outbox"(id,event_type,payload,effect_type,effect_id,event_ordinal,status,attempts) VALUES ($1::uuid,\'Cancelled\',\'{}\',\'Reservation\',$2::uuid,0,\'PENDING\',0)', id, input.reservation_id);
        return { resource_kind: "Reservation", resource_id: input.reservation_id, result_version: rows[0]!.version, outcome: "CANCELLED" };
      },
      project: (tx) => this.projectForParty(tx, input.reservation_id),
    }, input.idempotency_key, input).catch((error: unknown) => {
      if (error instanceof Error && error.message.includes("LOCK_PLAN_CHANGED")) throw new Error("DEAL_CHANGED", { cause: error });
      throw error;
    });
  }

  // Buyer-facing for buyer actors, seller-private for seller actors. Never leaks
  // seller cost/lot/revision evidence to the buyer.
  private async projectForParty(tx: Tx, reservationId: string): Promise<BuyerReservation | SellerReservation> {
    const r = await this.readParties(tx, reservationId);
    return r.buyer === this.actor.user_id
      ? this.projectBuyerReservation(tx, reservationId)
      : this.projectSellerReservation(tx, reservationId);
  }
  async confirm(raw: ConfirmRequest) {
    const input = ConfirmRequestSchema.parse(raw);
    return executeGuarded(this.db, {
      command: DEAL_COMMANDS.confirm, schema: ConfirmRequestSchema,
      identity: { kind: "USER", ...this.actor },
      discover: async (tx): Promise<LockPlan> => {
        const r = await this.readParties(tx, input.reservation_id);
        if (r.buyer !== this.actor.user_id) throw new Error("FORBIDDEN");
        const lots = await tx.$queryRawUnsafe<{ lot_id: string }[]>('SELECT a.lot_id FROM "ReservationAllocation" a JOIN "Reservation" x ON x.current_revision_id=a.revision_id AND x.id=a.reservation_id WHERE a.reservation_id=$1::uuid', input.reservation_id);
        return { kind: "COMPLETE", seller: r.seller, buyer: r.buyer, variant: r.variant, listing_ids: [r.listing], reservation_ids: [input.reservation_id], lot_ids: lots.map((l) => l.lot_id) };
      },
      authorize: (tx) => this.authorize(tx),
      validateNew: async (tx) => {
        const [r] = await tx.$queryRawUnsafe<{ version: number; quantity: number; agreed_unit_price_cents: string; status: string }[]>('SELECT version,quantity,agreed_unit_price_cents::text,status FROM "Reservation" WHERE id=$1::uuid', input.reservation_id);
        if (!r) throw new Error("NOT_FOUND");
        if (r.status !== "PENDING" || r.version !== input.expected_version || r.quantity !== input.confirmed_quantity || r.agreed_unit_price_cents !== input.confirmed_unit_price_cents) throw new Error("DEAL_CHANGED");
      },
      mutate: async (tx, id) => this.completeBundle(tx, id, input.reservation_id, "BUYER"),
      project: (tx) => this.projectBuyerReservation(tx, input.reservation_id),
    }, input.idempotency_key, input);
  }

  // Shared terminal bundle for buyer confirm and the due worker. The DB row lock
  // plus the conditional PENDING->PROCESSING update decide the winner; a loser
  // throws DEAL_CHANGED and leaves no partial ledger/transfer row.
  private async completeBundle(tx: Tx, id: string, reservationId: string, completedCause: string) {
    const begun = await tx.$queryRawUnsafe<{ id: string }[]>('UPDATE "Reservation" SET status=\'PROCESSING\' WHERE id=$1::uuid AND status=\'PENDING\' RETURNING id', reservationId);
    if (!begun.length) throw new Error("DEAL_CHANGED");
    const parties = await this.readParties(tx, reservationId);
    const allocations = await tx.$queryRawUnsafe<{ id: string; lot_id: string; variant_id: string; condition: Condition; quantity: number; source_unit_cost_cents: string | null; cost_provenance: "UNKNOWN" | "RECORDED_ZERO" | "RECORDED"; effective_unit_cost_cents: string; defaulted: boolean }[]>(
      'SELECT a.id,a.lot_id,a.variant_id,a.condition,a.quantity,a.source_unit_cost_cents::text,a.cost_provenance,a.effective_unit_cost_cents::text,a.defaulted FROM "ReservationAllocation" a JOIN "Reservation" r ON r.current_revision_id=a.revision_id AND r.id=a.reservation_id WHERE a.reservation_id=$1::uuid ORDER BY a.ordinal', reservationId,
    );
    for (const a of allocations) await tx.$executeRawUnsafe('UPDATE "Lot" SET quantity=quantity-$1::int,version=version+1 WHERE id=$2::uuid', a.quantity, a.lot_id);
    await tx.$executeRawUnsafe('INSERT INTO "Transfer"(id,reservation_id,reservation_revision_id,from_user_id,to_user_id,variant_id,condition,quantity,buyer_cost_cents,completed_cause,created_receipt_id) SELECT $1::uuid,r.id,r.current_revision_id,r.seller_id,r.buyer_id,r.variant_id,r.condition,r.quantity,r.agreed_unit_price_cents,$2,$1::uuid FROM "Reservation" r WHERE r.id=$3::uuid', id, completedCause, reservationId);
    for (const a of allocations) {
      await tx.$executeRawUnsafe('INSERT INTO "SaleAllocation"(id,transfer_id,reservation_allocation_id,lot_id,variant_id,condition,quantity,source_unit_cost_cents,cost_provenance,effective_unit_cost_cents,defaulted) VALUES ($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6::"Condition",$7::int,$8::bigint,$9::"CostProvenance",$10::bigint,$11)', randomUUID(), id, a.id, a.lot_id, a.variant_id, a.condition, a.quantity, a.source_unit_cost_cents, a.cost_provenance, a.effective_unit_cost_cents, a.defaulted);
    }
    const ledger = randomUUID();
    await tx.$executeRawUnsafe('INSERT INTO "LedgerEntry"(id,user_id,kind,variant_id,condition,quantity,proceeds_cents,cost_cents,gross_cents,reservation_id,transfer_id) SELECT $1::uuid,r.seller_id,\'SALE\',r.variant_id,r.condition,r.quantity,r.quantity*r.agreed_unit_price_cents,v.effective_cost_total_cents,r.quantity*r.agreed_unit_price_cents-v.effective_cost_total_cents,r.id,$2::uuid FROM "Reservation" r JOIN "ReservationRevision" v ON v.id=r.current_revision_id WHERE r.id=$3::uuid', ledger, id, reservationId);
    const buyerLot = randomUUID();
    await tx.$executeRawUnsafe('INSERT INTO "Lot"(id,user_id,variant_id,condition,quantity,unit_cost_cents,cost_provenance,acquired_at,fifo_tie_id,source_tx_id) SELECT $1::uuid,to_user_id,variant_id,condition,quantity,buyer_cost_cents,CASE WHEN buyer_cost_cents=0 THEN \'RECORDED_ZERO\'::"CostProvenance" ELSE \'RECORDED\'::"CostProvenance" END,now(),$1::uuid,id FROM "Transfer" WHERE id=$2::uuid', buyerLot, id);
    const done = await tx.$queryRawUnsafe<{ version: number }[]>('UPDATE "Reservation" SET status=\'COMPLETED\',completed_at=now(),completed_cause=$2,version=version+1 WHERE id=$1::uuid AND status=\'PROCESSING\' RETURNING version', reservationId, completedCause);
    if (!done.length) throw new Error("DEAL_CHANGED");
    await tx.$executeRawUnsafe('UPDATE "StockVersion" SET version=version+1 WHERE user_id=$1::uuid AND variant_id=$2::uuid', parties.seller, parties.variant);
    await tx.$executeRawUnsafe('UPDATE "StockVersion" SET version=version+1 WHERE user_id=$1::uuid AND variant_id=$2::uuid', parties.buyer, parties.variant);
    await tx.$executeRawUnsafe('INSERT INTO "Outbox"(id,event_type,payload,effect_type,effect_id,event_ordinal,status,attempts) VALUES ($1::uuid,\'Completed\',\'{}\',\'Reservation\',$2::uuid,0,\'PENDING\',0)', id, reservationId);
    return { resource_kind: "Reservation", resource_id: reservationId, result_version: done[0]!.version, outcome: "COMPLETED" };
  }

  // --- Seller quantity adjustment (ADJUST recipe) --------------------------------
  async previewAdjust(raw: AdjustPreviewRequest): Promise<AdjustPreview> {
    const input = AdjustPreviewRequestSchema.parse(raw);
    return this.db.$transaction(async (tx) => {
      await this.authorize(tx);
      const r = await this.readReservation(tx, input.reservation_id);
      if (r.seller_id !== this.actor.user_id) throw new Error("FORBIDDEN");
      if (r.status !== "PENDING" || r.version !== input.expected_reservation_version) throw new Error("PREVIEW_STALE");
      const [stock] = await tx.$queryRawUnsafe<{ version: number }[]>('SELECT version FROM "StockVersion" WHERE user_id=$1::uuid AND variant_id=$2::uuid', this.actor.user_id, r.variant_id);
      if ((stock?.version ?? 0) !== input.expected_stock_version) throw new Error("PREVIEW_STALE");
      if (input.quantity === r.quantity) throw new Error("VALIDATION");
      const allocations = await this.planAdjustAllocations(tx, input.reservation_id, r, input.quantity);
      const t = this.totals(allocations);
      const expires = Date.now() + TOKEN_TTL_MS;
      const token: AdjustToken = {
        kind: "ADJUST", owner: this.actor.user_id, expires, reservation_id: input.reservation_id,
        variant_id: r.variant_id, condition: r.condition, quantity: input.quantity,
        stock_version: stock?.version ?? 0, reservation_version: r.version,
        effective_cost_total_cents: t.effective_cost_total_cents, recorded_quantity: t.recorded_quantity,
        defaulted_quantity: t.defaulted_quantity, allocations,
      };
      return {
        reservation_id: input.reservation_id, variant_id: r.variant_id, condition: r.condition,
        quantity: input.quantity, agreed_unit_price_cents: r.agreed_unit_price_cents,
        stock_version: stock?.version ?? 0, reservation_version: r.version,
        effective_cost_total_cents: t.effective_cost_total_cents,
        recorded_quantity: t.recorded_quantity, defaulted_quantity: t.defaulted_quantity,
        allocations: allocations.map((a) => ({ lot_id: a.lot_id, condition: r.condition, quantity: a.quantity, source_unit_cost_cents: a.source_unit_cost_cents, cost_provenance: a.cost_provenance, effective_unit_cost_cents: a.effective_unit_cost_cents, defaulted: a.defaulted, expected_lot_version: a.lot_version, expected_cost_version: a.lot_cost_version })),
        preview_token: this.sign(token), expires_at: new Date(expires).toISOString(),
      };
    }, { isolationLevel: "RepeatableRead" });
  }

  private async planAdjustAllocations(tx: Tx, reservationId: string, r: ReservationRow, newQuantity: number): Promise<AllocationLine[]> {
    const current = await tx.$queryRawUnsafe<AllocationLine[]>('SELECT a.lot_id,a.ordinal,a.quantity,a.source_unit_cost_cents::text,a.cost_provenance,a.effective_unit_cost_cents::text,a.defaulted,a.lot_cost_version,a.lot_version_at_accept lot_version FROM "ReservationAllocation" a WHERE a.reservation_id=$1::uuid AND a.revision_id=$2::uuid ORDER BY a.ordinal', reservationId, r.current_revision_id);
    const lines: AllocationLine[] = [];
    let remaining = newQuantity;
    if (newQuantity < r.quantity) {
      for (const a of current) {
        const take = Math.min(remaining, a.quantity);
        if (take <= 0) break;
        lines.push({ ...a, quantity: take });
        remaining -= take;
      }
    } else {
      lines.push(...current);
      remaining = newQuantity - r.quantity;
      const lots = await tx.$queryRawUnsafe<PinnedLot[]>(
        `SELECT l.id,l.quantity,l.unit_cost_cents::text unit_cost_cents,l.cost_provenance,l.cost_version,l.version,
          coalesce((SELECT sum(p.quantity) FROM "ReservationAllocation" p JOIN "Reservation" rr ON rr.id=p.reservation_id AND rr.current_revision_id=p.revision_id
            WHERE p.lot_id=l.id AND rr.status IN ('PENDING','PROCESSING')),0)::int pinned
         FROM "Lot" l WHERE l.user_id=$1::uuid AND l.variant_id=$2::uuid AND l.condition=$3::"Condition" AND l.quantity>0
         ORDER BY l.acquired_at,l.fifo_tie_id,l.id`,
        this.actor.user_id, r.variant_id, r.condition,
      );
      let ordinal = current.length + 1;
      for (const lot of lots) {
        const free = lot.quantity - lot.pinned;
        if (free <= 0) continue;
        const take = Math.min(remaining, free);
        if (take <= 0) break;
        const last = lines[lines.length - 1];
        if (last && last.lot_id === lot.id) {
          lines[lines.length - 1] = { ...last, quantity: last.quantity + take };
        } else {
          lines.push({ lot_id: lot.id, ordinal: ordinal++, quantity: take, source_unit_cost_cents: lot.unit_cost_cents, cost_provenance: lot.cost_provenance, effective_unit_cost_cents: effective(lot.unit_cost_cents), defaulted: lot.unit_cost_cents === null, lot_cost_version: lot.cost_version, lot_version: lot.version });
        }
        remaining -= take;
      }
    }
    if (remaining !== 0) throw new Error("STOCK_PROTECTED");
    return lines.map((a, i) => ({ ...a, ordinal: i + 1 }));
  }

  async adjust(raw: z.infer<typeof AdjustRequestSchema>) {
    const input = AdjustRequestSchema.parse(raw);
    const token = this.verify<AdjustToken>(input.preview_token, "ADJUST");
    return executeGuarded(this.db, {
      command: DEAL_COMMANDS.adjust, schema: AdjustRequestSchema,
      identity: { kind: "USER", ...this.actor },
      discover: async (tx): Promise<LockPlan> => {
        const r = await this.readParties(tx, token.reservation_id);
        if (r.seller !== this.actor.user_id) throw new Error("FORBIDDEN");
        return { kind: "ADJUST", seller: r.seller, buyer: r.buyer, variant: r.variant, listing_ids: [r.listing], reservation_ids: [token.reservation_id], lot_ids: token.allocations.map((a) => a.lot_id) };
      },
      authorize: (tx) => this.authorize(tx),
      validateNew: async (tx) => {
        if (token.expires <= Date.now()) throw new Error("PREVIEW_EXPIRED");
        const [r] = await tx.$queryRawUnsafe<{ version: number }[]>('SELECT version FROM "Reservation" WHERE id=$1::uuid', token.reservation_id);
        if (!r || r.version !== token.reservation_version) throw new Error("PREVIEW_STALE");
        const [stock] = await tx.$queryRawUnsafe<{ version: number }[]>('SELECT version FROM "StockVersion" WHERE user_id=$1::uuid AND variant_id=$2::uuid', this.actor.user_id, token.variant_id);
        if ((stock?.version ?? 0) !== token.stock_version) throw new Error("PREVIEW_STALE");
      },
      mutate: async (tx, id) => {
        const body = { operation: "ADJUST", reservation_id: token.reservation_id, new_quantity: token.quantity, stock_version: token.stock_version, reservation_version: token.reservation_version };
        const [row] = await tx.$queryRawUnsafe<{ plan: AdjustPlan }[]>('SELECT plan_adjust_v1($1::jsonb) plan', JSON.stringify(body));
        const p = row!.plan;
        await tx.$executeRawUnsafe('INSERT INTO "ReservationRevision"(id,reservation_id,revision_no,quantity,agreed_unit_price_cents,effective_cost_total_cents,recorded_quantity,defaulted_quantity,actor_id,cause,prior_revision_id) VALUES ($1::uuid,$2::uuid,$3::int,$4::int,$5::bigint,$6::bigint,$7::int,$8::int,$9::uuid,\'ADJUST\',$10::uuid)', p.new_revision, token.reservation_id, p.prior_revision_no + 1, p.new_quantity, p.price, p.effective_cost_total_cents, p.recorded_quantity, p.defaulted_quantity, this.actor.user_id, p.prior_revision_id);
        for (const a of p.allocations) {
          await tx.$executeRawUnsafe('INSERT INTO "ReservationAllocation"(id,reservation_id,revision_id,lot_id,seller_id,variant_id,condition,ordinal,quantity,source_unit_cost_cents,cost_provenance,effective_unit_cost_cents,defaulted,lot_cost_version,lot_version_at_accept) VALUES ($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6::uuid,$7::"Condition",$8::int,$9::int,$10::bigint,$11::"CostProvenance",$12::bigint,$13,$14::int,$15::int)', a.allocation_id, token.reservation_id, p.new_revision, a.lot_id, this.actor.user_id, token.variant_id, p.condition, a.ordinal, a.quantity, a.source_unit_cost_cents, a.cost_provenance, a.effective_unit_cost_cents, a.defaulted, a.lot_cost_version, a.lot_version_at_accept);
        }
        await tx.$executeRawUnsafe('UPDATE "Reservation" SET quantity=$1::int,current_revision_id=$2::uuid,version=version+1 WHERE id=$3::uuid', p.new_quantity, p.new_revision, token.reservation_id);
        await tx.$executeRawUnsafe('UPDATE "StockVersion" SET version=version+1 WHERE user_id=$1::uuid AND variant_id=$2::uuid', this.actor.user_id, token.variant_id);
        await tx.$executeRawUnsafe('INSERT INTO "Outbox"(id,event_type,payload,effect_type,effect_id,event_ordinal,status,attempts) VALUES ($1::uuid,\'Adjusted\',\'{}\',\'Reservation\',$2::uuid,$3::int,\'PENDING\',0)', id, token.reservation_id, token.reservation_version + 1);
        return { resource_kind: "Reservation", resource_id: token.reservation_id, result_version: token.reservation_version + 1, outcome: "ACCEPTED" };
      },
      project: (tx) => this.projectSellerReservation(tx, token.reservation_id),
    }, input.idempotency_key, input);
  }

  // --- Reserved-cost correction (COST_RECONCILE recipe) --------------------------
  async previewCostCorrection(raw: CostCorrectionPreviewRequest): Promise<CostCorrectionPreview> {
    const input = CostCorrectionPreviewRequestSchema.parse(raw);
    return this.db.$transaction(async (tx) => {
      await this.authorize(tx);
      const [lot] = await tx.$queryRawUnsafe<{ id: string; variant_id: string; unit_cost_cents: string | null; cost_provenance: "UNKNOWN" | "RECORDED_ZERO" | "RECORDED"; cost_version: number; version: number }[]>('SELECT id,variant_id,unit_cost_cents::text,cost_provenance,cost_version,version FROM "Lot" WHERE id=$1::uuid AND user_id=$2::uuid', input.lot_id, this.actor.user_id);
      if (!lot) throw new Error("NOT_FOUND");
      const [stock] = await tx.$queryRawUnsafe<{ version: number }[]>('SELECT version FROM "StockVersion" WHERE user_id=$1::uuid AND variant_id=$2::uuid', this.actor.user_id, lot.variant_id);
      if ((stock?.version ?? 0) !== input.expected_stock_version || lot.version !== input.expected_lot_version || lot.cost_version !== input.expected_cost_version) throw new Error("PREVIEW_STALE");
      if (JSON.stringify(costOf(lot.unit_cost_cents, lot.cost_provenance)) === JSON.stringify(input.cost)) throw new Error("VALIDATION");
      const affected = await tx.$queryRawUnsafe<{ reservation_id: string; quantity: number; version: number; effective_cost_total_cents: string; corrected_quantity: number; corrected_total: string }[]>(
        'SELECT r.id reservation_id,r.quantity,r.version,v.effective_cost_total_cents::text,(SELECT sum(a.quantity)::int FROM "ReservationAllocation" a WHERE a.revision_id=r.current_revision_id AND a.lot_id=$3::uuid) corrected_quantity,(SELECT sum(a.quantity*a.effective_unit_cost_cents)::text FROM "ReservationAllocation" a WHERE a.revision_id=r.current_revision_id AND a.lot_id=$3::uuid) corrected_total FROM "Reservation" r JOIN "ReservationRevision" v ON v.id=r.current_revision_id WHERE r.status=\'PENDING\' AND r.seller_id=$1::uuid AND r.variant_id=$2::uuid AND EXISTS(SELECT 1 FROM "ReservationAllocation" a WHERE a.reservation_id=r.id AND a.revision_id=r.current_revision_id AND a.lot_id=$3::uuid) ORDER BY r.id',
        this.actor.user_id, lot.variant_id, input.lot_id,
      );
      if (affected.length) {
        const newUnit = input.cost.unit_cost?.amount_cents ?? "0";
        const expires = Date.now() + TOKEN_TTL_MS;
        const token: CostToken = {
          kind: "COST", owner: this.actor.user_id, expires, lot_id: input.lot_id, variant_id: lot.variant_id, cost: input.cost, reason: input.reason, stock_version: input.expected_stock_version,
          affected: affected.map((a) => {
            const beforeTotal = a.effective_cost_total_cents;
            const afterTotal = (BigInt(beforeTotal) - BigInt(a.corrected_total) + BigInt(a.corrected_quantity) * BigInt(newUnit)).toString();
            return { reservation_id: a.reservation_id, quantity: a.quantity, before_cost_total_cents: beforeTotal, after_cost_total_cents: afterTotal, expected_version: a.version };
          }),
        };
        return { lot_id: input.lot_id, variant_id: lot.variant_id, cost: input.cost, affected: token.affected, preview_token: this.sign(token), expires_at: new Date(expires).toISOString() };
      }
      // No active pins: the ordinary (non-review) correction still uses the
      // reconciliation recipe but affects zero reservations.
      const expires = Date.now() + TOKEN_TTL_MS;
      const token: CostToken = { kind: "COST", owner: this.actor.user_id, expires, lot_id: input.lot_id, variant_id: lot.variant_id, cost: input.cost, reason: input.reason, stock_version: input.expected_stock_version, affected: [] };
      return { lot_id: input.lot_id, variant_id: lot.variant_id, cost: input.cost, affected: [], preview_token: this.sign(token), expires_at: new Date(expires).toISOString() };
    }, { isolationLevel: "RepeatableRead" });
  }

  async costCorrection(raw: CostCorrectionRequest): Promise<{ receipt_id: string; current: CostCorrectionResult }> {
    const input = CostCorrectionRequestSchema.parse(raw);
    const token = this.verify<CostToken>(input.preview_token, "COST");
    if (canonicalPayload(token.cost) !== canonicalPayload(input.cost) || token.reason !== input.reason || token.lot_id !== input.lot_id) throw new Error("FORBIDDEN");
    const schema = CostCorrectionRequestSchema;
    return executeGuarded(this.db, {
      command: DEAL_COMMANDS.costCorrection, schema,
      identity: { kind: "USER", ...this.actor },
      discover: async (tx): Promise<LockPlan> => {
        const lots = await tx.$queryRawUnsafe<{ id: string }[]>('SELECT id FROM "Lot" WHERE id=$1::uuid AND user_id=$2::uuid', token.lot_id, this.actor.user_id);
        if (!lots.length) throw new Error("NOT_FOUND");
        const reservations = await tx.$queryRawUnsafe<{ id: string }[]>('SELECT r.id FROM "Reservation" r WHERE r.status=\'PENDING\' AND r.seller_id=$1::uuid AND r.variant_id=$2::uuid AND EXISTS(SELECT 1 FROM "ReservationAllocation" a WHERE a.reservation_id=r.id AND a.revision_id=r.current_revision_id AND a.lot_id=$3::uuid)', this.actor.user_id, token.variant_id, token.lot_id);
        return { kind: "COST_RECONCILE", seller: this.actor.user_id, variant: token.variant_id, listing_ids: [], reservation_ids: reservations.map((r) => r.id), lot_ids: [token.lot_id] };
      },
      authorize: (tx) => this.authorize(tx),
      validateNew: async (tx) => {
        if (token.expires <= Date.now()) throw new Error("PREVIEW_EXPIRED");
        const [stock] = await tx.$queryRawUnsafe<{ version: number }[]>('SELECT version FROM "StockVersion" WHERE user_id=$1::uuid AND variant_id=$2::uuid', this.actor.user_id, token.variant_id);
        if ((stock?.version ?? 0) !== input.expected_stock_version || input.expected_stock_version !== token.stock_version) throw new Error("PREVIEW_STALE");
        const [lot] = await tx.$queryRawUnsafe<{ cost_version: number; version: number }[]>('SELECT cost_version,version FROM "Lot" WHERE id=$1::uuid', token.lot_id);
        if (!lot || lot.version !== input.expected_lot_version || lot.cost_version !== input.expected_cost_version) throw new Error("PREVIEW_STALE");
        // Every affected reservation must still be PENDING at its previewed version.
        for (const a of token.affected) {
          const [r] = await tx.$queryRawUnsafe<{ version: number; status: string }[]>('SELECT version,status FROM "Reservation" WHERE id=$1::uuid', a.reservation_id);
          if (!r || r.status !== "PENDING" || r.version !== a.expected_version) throw new Error("PREVIEW_STALE");
        }
      },
      mutate: async (tx, id) => {
        const cents = input.cost.unit_cost?.amount_cents ?? null;
        const provenance = input.cost.cost_provenance;
        const [before] = await tx.$queryRawUnsafe<{ unit_cost_cents: string | null; cost_provenance: "UNKNOWN" | "RECORDED_ZERO" | "RECORDED"; cost_version: number }[]>('SELECT unit_cost_cents::text,cost_provenance,cost_version FROM "Lot" WHERE id=$1::uuid', token.lot_id);
        await tx.$executeRawUnsafe('INSERT INTO "CostCorrection"(id,lot_id,before_cents,after_cents,before_provenance,after_provenance,prior_cost_version,reason,actor_id,created_receipt_id) VALUES ($1::uuid,$2::uuid,$3::bigint,$4::bigint,$5::"CostProvenance",$6::"CostProvenance",$7::int,$8,$9::uuid,$1::uuid)', id, token.lot_id, before!.unit_cost_cents, cents, before!.cost_provenance, provenance, before!.cost_version, input.reason, this.actor.user_id);
        await tx.$executeRawUnsafe('UPDATE "Lot" SET unit_cost_cents=$1::bigint,cost_provenance=$2::"CostProvenance",cost_version=cost_version+1 WHERE id=$3::uuid', cents, provenance, token.lot_id);
        for (const a of token.affected) {
          await tx.$executeRawUnsafe('INSERT INTO "ReservationRevision"(id,reservation_id,revision_no,quantity,agreed_unit_price_cents,effective_cost_total_cents,recorded_quantity,defaulted_quantity,actor_id,cause,prior_revision_id,cost_correction_id) SELECT md5($1::text||r.id::text)::uuid,r.id,v.revision_no+1,v.quantity,v.agreed_unit_price_cents,$2::bigint,(SELECT coalesce(sum(aa.quantity) FILTER (WHERE CASE WHEN aa.lot_id=$6::uuid THEN $3::bigint IS NOT NULL ELSE NOT aa.defaulted END),0)::int FROM "ReservationAllocation" aa WHERE aa.revision_id=v.id),(SELECT coalesce(sum(aa.quantity) FILTER (WHERE CASE WHEN aa.lot_id=$6::uuid THEN $3::bigint IS NULL ELSE aa.defaulted END),0)::int FROM "ReservationAllocation" aa WHERE aa.revision_id=v.id),$4::uuid,\'COST_RECONCILE\',v.id,$1::uuid FROM "Reservation" r JOIN "ReservationRevision" v ON v.id=r.current_revision_id WHERE r.id=$5::uuid', id, a.after_cost_total_cents, cents, this.actor.user_id, a.reservation_id, token.lot_id);
          await tx.$executeRawUnsafe('INSERT INTO "ReservationAllocation" SELECT md5($1::text||aa.id::text)::uuid,aa.reservation_id,md5($1::text||aa.reservation_id::text)::uuid,aa.lot_id,aa.seller_id,aa.variant_id,aa.condition,aa.ordinal,aa.quantity,CASE WHEN aa.lot_id=$5::uuid THEN $2::bigint ELSE aa.source_unit_cost_cents END,CASE WHEN aa.lot_id=$5::uuid THEN $3::"CostProvenance" ELSE aa.cost_provenance END,CASE WHEN aa.lot_id=$5::uuid THEN coalesce($2::bigint,0) ELSE aa.effective_unit_cost_cents END,CASE WHEN aa.lot_id=$5::uuid THEN $2::bigint IS NULL ELSE aa.defaulted END,aa.lot_cost_version+CASE WHEN aa.lot_id=$5::uuid THEN 1 ELSE 0 END,aa.lot_version_at_accept FROM "ReservationAllocation" aa JOIN "Reservation" r ON r.id=aa.reservation_id AND r.current_revision_id=aa.revision_id WHERE r.id=$4::uuid', id, cents, provenance, a.reservation_id, token.lot_id);
          await tx.$executeRawUnsafe('UPDATE "Reservation" SET current_revision_id=md5($1::text||id::text)::uuid,version=version+1 WHERE id=$2::uuid', id, a.reservation_id);
        }
        await tx.$executeRawUnsafe('UPDATE "StockVersion" SET version=version+1 WHERE user_id=$1::uuid AND variant_id=$2::uuid', this.actor.user_id, token.variant_id);
        await tx.$executeRawUnsafe('INSERT INTO "Outbox"(id,event_type,payload,effect_type,effect_id,event_ordinal,status,attempts) VALUES ($1::uuid,\'CostReconciled\',\'{}\',\'CostCorrection\',$1::uuid,0,\'PENDING\',0)', id);
        const [lot] = await tx.$queryRawUnsafe<{ cost_version: number }[]>('SELECT cost_version FROM "Lot" WHERE id=$1::uuid', token.lot_id);
        return { resource_kind: "CostCorrection", resource_id: id, result_version: lot!.cost_version, outcome: "ACCEPTED" };
      },
      project: async (tx, accepted) => {
        const [audit] = await tx.$queryRawUnsafe<{ lot_id: string; before_cents: string | null; after_cents: string | null; before_provenance: "UNKNOWN" | "RECORDED_ZERO" | "RECORDED"; after_provenance: "UNKNOWN" | "RECORDED_ZERO" | "RECORDED"; cost_version: number; affected_revisions: number }[]>('SELECT c.lot_id,c.before_cents::text,c.after_cents::text,c.before_provenance,c.after_provenance,c.prior_cost_version+1 cost_version,(SELECT count(*)::int FROM "ReservationRevision" WHERE cost_correction_id=c.id) affected_revisions FROM "CostCorrection" c WHERE c.id=$1::uuid AND c.actor_id=$2::uuid', accepted.resource_id, this.actor.user_id);
        if (!audit) throw new Error("NOT_FOUND");
        return { lot_id: audit.lot_id, before: costOf(audit.before_cents, audit.before_provenance), after: costOf(audit.after_cents, audit.after_provenance), cost_version: audit.cost_version, affected_revisions: audit.affected_revisions };
      },
    }, input.idempotency_key, input);
  }

  // --- Financial correction (FINANCIAL_CORRECTION recipe) ------------------------
  async financialCorrection(raw: FinancialCorrectionRequest): Promise<{ receipt_id: string; current: FinancialCorrectionResult }> {
    const input = FinancialCorrectionRequestSchema.parse(raw);
    return executeGuarded(this.db, {
      command: DEAL_COMMANDS.financialCorrection, schema: FinancialCorrectionRequestSchema,
      identity: { kind: "USER", ...this.actor },
      discover: async (tx): Promise<LockPlan> => {
        const [ledger] = await tx.$queryRawUnsafe<{ user_id: string; variant_id: string }[]>('SELECT user_id,variant_id FROM "LedgerEntry" WHERE id=$1::uuid', input.ledger_entry_id);
        if (!ledger || ledger.user_id !== this.actor.user_id) throw new Error("NOT_FOUND");
        return { kind: "FINANCIAL_CORRECTION", seller: this.actor.user_id, variant: ledger.variant_id, ledger_entry_id: input.ledger_entry_id, listing_ids: [], reservation_ids: [], lot_ids: [] };
      },
      authorize: (tx) => this.authorize(tx),
      validateNew: async () => {},
      mutate: async (tx, id) => {
        const [ledger] = await tx.$queryRawUnsafe<{ proceeds_cents: string; cost_cents: string; gross_cents: string }[]>('SELECT proceeds_cents::text,cost_cents::text,gross_cents::text FROM "LedgerEntry" WHERE id=$1::uuid', input.ledger_entry_id);
        const before = { proceeds_cents: ledger!.proceeds_cents, cost_cents: ledger!.cost_cents, gross_cents: ledger!.gross_cents };
        await tx.$executeRawUnsafe('INSERT INTO "FinancialCorrection"(id,ledger_entry_id,before,after,reason,actor_id,created_receipt_id) VALUES ($1::uuid,$2::uuid,$3::jsonb,$4::jsonb,$5,$6::uuid,$1::uuid)', id, input.ledger_entry_id, JSON.stringify(before), JSON.stringify(input.after), input.reason, this.actor.user_id);
        await tx.$executeRawUnsafe('INSERT INTO "Outbox"(id,event_type,payload,effect_type,effect_id,event_ordinal,status,attempts) VALUES ($1::uuid,\'FinancialCorrected\',\'{}\',\'FinancialCorrection\',$1::uuid,0,\'PENDING\',0)', id);
        return { resource_kind: "FinancialCorrection", resource_id: id, result_version: 1, outcome: "ACCEPTED" };
      },
      project: async (tx, accepted) => {
        const [row] = await tx.$queryRawUnsafe<FinancialCorrectionResult[]>('SELECT ledger_entry_id,before,after,to_char(created_at AT TIME ZONE \'UTC\',\'YYYY-MM-DD"T"HH24:MI:SS.US"Z"\') created_at FROM "FinancialCorrection" WHERE id=$1::uuid AND actor_id=$2::uuid', accepted.resource_id, this.actor.user_id);
        if (!row) throw new Error("NOT_FOUND");
        return row;
      },
    }, input.idempotency_key, input);
  }

  // --- Read models ---------------------------------------------------------------
  // The HTTP status surface can resolve an independent terminal projection;
  // active-only methods below retain their existing B4 contracts unchanged.
  async statusBuyerDetail(id:string):Promise<BuyerStatus> {
    const compacted=await this.readCompactedTerminal(id,'BUYER');
    return compacted ? BuyerStatusSchema.parse(compacted) : this.statusBuyer(id);
  }
  async statusSellerDetail(id:string):Promise<SellerStatus> {
    const compacted=await this.readCompactedTerminal(id,'SELLER');
    return compacted ? SellerStatusSchema.parse(compacted) : this.statusSeller(id);
  }
  private async readCompactedTerminal(id:string,role:'BUYER'|'SELLER'):Promise<unknown|null> {
    IdSchema.parse(id);
    return this.db.$transaction(async tx=>{
      await this.authorize(tx);
      const active=await tx.$queryRawUnsafe<{id:string}[]>('SELECT id FROM "Reservation" WHERE id=$1::uuid',id);
      if(active.length) return null;
      const rows=await tx.$queryRawUnsafe<{projection:unknown}[]>(`SELECT
        jsonb_build_object('state','COMPACTED','role',b.role,'terminal_effect_id',b.terminal_effect_id,
          'terminal_transaction_id',b.terminal_transaction_id,'outcome',b.outcome,'variant_id',b.variant_id,
          'condition',b.condition,'quantity',b.agreed_quantity,'agreed_unit_price_cents',b.agreed_unit_price_cents::text,
          'completed_at',to_char(b.completed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')) ||
        CASE WHEN b.role='SELLER' THEN jsonb_build_object('ledger_entry_id',b.ledger_entry_id)
        ELSE jsonb_build_object('acquisition',CASE WHEN a.id IS NULL THEN NULL ELSE
          jsonb_build_object('acquisition_id',a.id,'variant_id',a.variant_id,'condition',a.condition,
           'quantity',a.original_quantity,'unit_cost_cents',a.agreed_unit_cost_cents::text,
           'completed_at',to_char(b.completed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')) END) END projection
        FROM "CounterpartBusiness" b LEFT JOIN "CounterpartAcquisition" a ON a.id=b.acquisition_id AND a.owner_id=b.owner_id
        WHERE b.owner_id=$1::uuid AND b.terminal_effect_id=$2::uuid AND b.role=$3`,this.actor.user_id,id,role);
      return rows[0]?.projection??null;
    },{isolationLevel:'RepeatableRead'});
  }
  async statusSeller(reservationId: string): Promise<SellerReservation> {
    IdSchema.parse(reservationId);
    return this.db.$transaction(async (tx) => {
      await this.authorize(tx);
      const r = await this.readReservation(tx, reservationId);
      if (r.seller_id !== this.actor.user_id) throw new Error("FORBIDDEN");
      return this.projectSellerReservation(tx, reservationId);
    }, { isolationLevel: "RepeatableRead" });
  }

  async statusBuyer(reservationId: string): Promise<BuyerReservation> {
    IdSchema.parse(reservationId);
    return this.db.$transaction(async (tx) => {
      await this.authorize(tx);
      const r = await this.readParties(tx, reservationId);
      if (r.buyer !== this.actor.user_id) throw new Error("FORBIDDEN");
      return this.projectBuyerReservation(tx, reservationId);
    }, { isolationLevel: "RepeatableRead" });
  }

  private async readParties(tx: Tx, reservationId: string): Promise<{ seller: string; buyer: string; variant: string; listing: string; status: string }> {
    const [r] = await tx.$queryRawUnsafe<{ seller: string; buyer: string; variant: string; listing: string; status: string }[]>('SELECT seller_id seller,buyer_id buyer,variant_id variant,listing_id listing,status FROM "Reservation" WHERE id=$1::uuid', reservationId);
    if (!r) throw new Error("NOT_FOUND");
    return r;
  }

  private async readReservation(tx: Tx, reservationId: string): Promise<ReservationRow> {
    const [r] = await tx.$queryRawUnsafe<ReservationRow[]>('SELECT id,listing_id,seller_id,buyer_id,variant_id,condition,quantity,agreed_unit_price_cents::text,status,version,current_revision_id FROM "Reservation" WHERE id=$1::uuid', reservationId);
    if (!r) throw new Error("NOT_FOUND");
    return r;
  }

  private async projectSellerReservation(tx: Tx, reservationId: string): Promise<SellerReservation> {
    const r = await this.readReservation(tx, reservationId);
    const [revision] = await tx.$queryRawUnsafe<{ id: string; revision_no: number; quantity: number; agreed_unit_price_cents: string; effective_cost_total_cents: string; recorded_quantity: number; defaulted_quantity: number; cause: string; accepted_at: string }[]>(
      'SELECT id,revision_no,quantity,agreed_unit_price_cents::text,effective_cost_total_cents::text,recorded_quantity,defaulted_quantity,cause,to_char(accepted_at AT TIME ZONE \'UTC\',\'YYYY-MM-DD"T"HH24:MI:SS.US"Z"\') accepted_at FROM "ReservationRevision" WHERE id=$1::uuid', r.current_revision_id,
    );
    const [sold] = await tx.$queryRawUnsafe<{ sold_at: string; due_at: string }[]>('SELECT to_char(sold_at AT TIME ZONE \'UTC\',\'YYYY-MM-DD"T"HH24:MI:SS.US"Z"\') sold_at,to_char(due_at AT TIME ZONE \'UTC\',\'YYYY-MM-DD"T"HH24:MI:SS.US"Z"\') due_at FROM "Reservation" WHERE id=$1::uuid', reservationId);
    return {
      reservation_id: r.id, listing_id: r.listing_id, variant_id: r.variant_id, condition: r.condition,
      quantity: r.quantity, agreed_unit_price_cents: r.agreed_unit_price_cents, status: r.status as SellerReservation["status"],
      sold_at: sold!.sold_at, due_at: sold!.due_at, version: r.version,
      current_revision: {
        revision_id: revision!.id, revision_no: revision!.revision_no, quantity: revision!.quantity,
        agreed_unit_price_cents: revision!.agreed_unit_price_cents, effective_cost_total_cents: revision!.effective_cost_total_cents,
        recorded_quantity: revision!.recorded_quantity, defaulted_quantity: revision!.defaulted_quantity,
        cause: revision!.cause, accepted_at: revision!.accepted_at,
      },
    };
  }

  private async projectBuyerReservation(tx: Tx, reservationId: string): Promise<BuyerReservation> {
    const r = await this.readReservation(tx, reservationId);
    const [sold] = await tx.$queryRawUnsafe<{ sold_at: string; due_at: string; completed_cause: string | null }[]>('SELECT to_char(sold_at AT TIME ZONE \'UTC\',\'YYYY-MM-DD"T"HH24:MI:SS.US"Z"\') sold_at,to_char(due_at AT TIME ZONE \'UTC\',\'YYYY-MM-DD"T"HH24:MI:SS.US"Z"\') due_at,completed_cause FROM "Reservation" WHERE id=$1::uuid', reservationId);
    const acquisition = r.status === "COMPLETED"
      ? await this.readAcquisition(tx, reservationId)
      : null;
    return {
      reservation_id: r.id, status: r.status as BuyerReservation["status"], version: r.version,
      quantity: r.quantity, agreed_unit_price_cents: r.agreed_unit_price_cents, condition: r.condition,
      sold_at: sold!.sold_at, due_at: sold!.due_at, completed_cause: sold!.completed_cause,
      acquisition,
    };
  }

  private async readAcquisition(tx: Tx, reservationId: string) {
    const [t] = await tx.$queryRawUnsafe<{ transfer_id: string; variant_id: string; condition: Condition; quantity: number; unit_cost_cents: string; completed_at: string }[]>(
      'SELECT t.id transfer_id,t.variant_id,t.condition,t.quantity,t.buyer_cost_cents::text unit_cost_cents,to_char(t.created_at AT TIME ZONE \'UTC\',\'YYYY-MM-DD"T"HH24:MI:SS.US"Z"\') completed_at FROM "Transfer" t WHERE t.reservation_id=$1::uuid', reservationId,
    );
    if (!t) return null;
    return { transfer_id: t.transfer_id, variant_id: t.variant_id, condition: t.condition, quantity: t.quantity, unit_cost_cents: t.unit_cost_cents, completed_at: t.completed_at };
  }

  // --- HMAC signing --------------------------------------------------------------
  private sign(token: SignedToken & Record<string, unknown>) {
    const payload = Buffer.from(JSON.stringify(token)).toString("base64url");
    return `${payload}.${createHmac("sha256", this.key).update(payload).digest("base64url")}`;
  }
  private verify<T extends SignedToken>(token: string, kind: string): T {
    try {
      const parts = token.split(".");
      if (parts.length !== 2) throw new Error();
      const [payload, mac] = parts as [string, string];
      const expected = createHmac("sha256", this.key).update(payload).digest();
      const actual = Buffer.from(mac, "base64url");
      if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) throw new Error();
      const parsed = JSON.parse(Buffer.from(payload, "base64url").toString()) as T;
      if (parsed.owner !== this.actor.user_id || (parsed as { kind?: string }).kind !== kind || !Number.isSafeInteger(parsed.expires)) throw new Error();
      return parsed;
    } catch { throw new Error("FORBIDDEN"); }
  }
}

type ReservationRow = { id: string; listing_id: string; seller_id: string; buyer_id: string; variant_id: string; condition: Condition; quantity: number; agreed_unit_price_cents: string; status: string; version: number; current_revision_id: string };
type AdjustPlan = {
  new_revision: string; prior_revision_id: string; prior_revision_no: number; new_quantity: number; price: string; condition: Condition;
  effective_cost_total_cents: string; recorded_quantity: number; defaulted_quantity: number;
  allocations: { allocation_id: string; lot_id: string; ordinal: number; quantity: number; source_unit_cost_cents: string | null; cost_provenance: "UNKNOWN" | "RECORDED_ZERO" | "RECORDED"; effective_unit_cost_cents: string; defaulted: boolean; lot_cost_version: number; lot_version_at_accept: number }[];
};
