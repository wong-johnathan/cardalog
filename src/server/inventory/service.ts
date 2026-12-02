import "server-only";
import { createHmac, timingSafeEqual } from "node:crypto";
import type { z } from "zod";
import type { PrismaClient } from "../generated/prisma/client";
import { executeGuarded } from "../transactions/kernel";
import type { LockPlan, Tx } from "../transactions/locks";
import { canonicalPayload, GameSchema, IdSchema, type Game } from "../../contracts/common";
import {
  AddLotRequestSchema, CorrectCostRequestSchema, InventoryCommitRequestSchema,
  InventoryPreviewRequestSchema, KeepRequestSchema,
  type AddLotRequest, type CorrectCostRequest, type InventoryCommitRequest,
  type InventoryPreview, type InventoryPreviewRequest, type KeepRequest, type PrivateLot,
} from "../../contracts/inventory";
import { planInventory, type InventoryState, type Operation } from "./planner";

export type InventoryActor = Readonly<{ user_id: string; session_id: string }>;
type Cost = PrivateLot["cost"];
type Condition = PrivateLot["condition"];
type Body = Record<string, unknown> & { operation: string; stock_version: number };
type PlannedLot = { before: Record<string, unknown> | null; after: Record<string, unknown>; allocation: Record<string, unknown> | null };
type Plan = { operation: string; lots: PlannedLot[]; keep: { keep: number | null }; audit: Record<string, unknown> };
type Token = { owner: string; variant_id: string; expires: number; body: Body; allocations: unknown };
type LotRow = { id: string; condition: Condition; quantity: number; unit_cost_cents: string | null; cost_provenance: Cost["cost_provenance"]; acquired_at: string; fifo_tie_id: string; version: number; cost_version: number };
export type State = Readonly<{ stock_version: number; keep: number; lots: readonly PrivateLot[]; owned: number; offered: number; reserved: number; removable: number; retained: number }>;
const CostPreviewSchema = CorrectCostRequestSchema.omit({ preview_token: true, idempotency_key: true });
const TOKEN_TTL_MS = 15 * 60 * 1000;
const costOf = (l: LotRow): Cost => l.unit_cost_cents === null
  ? { unit_cost: null, cost_provenance: "UNKNOWN" }
  : { unit_cost: { amount_cents: l.unit_cost_cents, currency: "USD" }, cost_provenance: l.cost_provenance as "RECORDED" | "RECORDED_ZERO" };
const costBody = (cost?: Cost) => ({ cost_cents: cost?.unit_cost?.amount_cents ?? null, provenance: cost?.cost_provenance ?? "UNKNOWN" });
const costIntent = (input: z.infer<typeof CostPreviewSchema>): Body => ({ operation: "COST", stock_version: input.expected_stock_version, lot_id: input.lot_id, lot_version: input.expected_lot_version, cost_version: input.expected_cost_version, ...costBody(input.cost), reason: input.reason });
const operationOf = (body: Body): Operation => {
  if (body.operation === "TRIM") return { operation: "TRIM" };
  if (body.operation === "REMOVE") return { operation: "REMOVE", condition: body.condition as Condition, quantity: body.quantity as number };
  if (body.operation === "RECLASSIFY") return { operation: "RECLASSIFY", condition: body.condition as Condition, to_condition: body.to_condition as Condition, quantity: body.quantity as number };
  throw new Error("FORBIDDEN");
};

export class InventoryService {
  constructor(private readonly db: PrismaClient, private readonly actor: InventoryActor, private readonly key: Buffer) {
    if (key.length < 32) throw new Error("INVENTORY_KEY_REQUIRED");
  }
  private plan(variant: string): LockPlan {
    return { kind: "INVENTORY", owner: this.actor.user_id, variant, listing_ids: [], reservation_ids: [], lot_ids: [] };
  }
  private async authorize(tx: Tx) {
    const rows = await tx.$queryRawUnsafe<{ id: string }[]>('SELECT s.id FROM "Session" s JOIN "User" u ON u.id=s.user_id WHERE s.id=$1::uuid AND s.user_id=$2::uuid AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp() AND u.disabled_at IS NULL', this.actor.session_id, this.actor.user_id);
    if (!rows.length) throw new Error("FORBIDDEN");
  }
  private async snapshot(tx: Tx, variant: string, game?: Game): Promise<{ state: State; planner: InventoryState }> {
    await this.authorize(tx);
    // Resolve the immutable variant's owning game before reading private lots.
    // The optional game is a view boundary, never a caller-supplied identity.
    const [policy] = await tx.$queryRawUnsafe<{ keep: number }[]>('SELECT COALESCE(k.keep,p.keep_default,CASE WHEN v.finish=\'NORMAL\' THEN 4 ELSE 1 END) keep FROM "Variant" v JOIN "Printing" pr ON pr.id=v.printing_id JOIN "Card" ca ON ca.id=pr.card_id LEFT JOIN "KeepOverride" k ON k.user_id=$1::uuid AND k.variant_id=v.id LEFT JOIN "VariantPolicy" p ON p.user_id=$1::uuid AND p.game_code=ca.game_code WHERE v.id=$2::uuid AND ($3::"GameCode" IS NULL OR ca.game_code=$3::"GameCode")', this.actor.user_id, variant, game ?? null);
    if (!policy) throw new Error("NOT_FOUND");
    // Keep PostgreSQL microseconds in FIFO ordering; JS Date would truncate ties.
    const lots = await tx.$queryRawUnsafe<LotRow[]>('SELECT id,condition,quantity,unit_cost_cents::text,cost_provenance,to_char(acquired_at AT TIME ZONE \'UTC\',\'YYYY-MM-DD"T"HH24:MI:SS.US"Z"\') acquired_at,fifo_tie_id,version,cost_version FROM "Lot" WHERE user_id=$1::uuid AND variant_id=$2::uuid ORDER BY acquired_at,fifo_tie_id,id', this.actor.user_id, variant);
    const [stock] = await tx.$queryRawUnsafe<{ version: number }[]>('SELECT version FROM "StockVersion" WHERE user_id=$1::uuid AND variant_id=$2::uuid', this.actor.user_id, variant);
    const pinned = await tx.$queryRawUnsafe<{ lot_id: string; n: number }[]>('SELECT p.lot_id,SUM(p.quantity)::int n FROM "ReservationAllocation" p JOIN "Reservation" r ON r.id=p.reservation_id AND r.current_revision_id=p.revision_id WHERE r.seller_id=$1::uuid AND r.variant_id=$2::uuid AND r.status IN (\'PENDING\',\'PROCESSING\') GROUP BY p.lot_id', this.actor.user_id, variant);
    const offered = await tx.$queryRawUnsafe<{ condition: Condition; n: number }[]>('SELECT condition,SUM(quantity)::int n FROM "Listing" WHERE seller_id=$1::uuid AND variant_id=$2::uuid AND status=\'ACTIVE\' GROUP BY condition', this.actor.user_id, variant);
    const planner: InventoryState = { stock_version: stock?.version ?? 0, keep: policy.keep, lots: lots.map(l => ({ ...l, pinned: pinned.find(p => p.lot_id === l.id)?.n ?? 0 })), offered: Object.fromEntries(offered.map(o => [o.condition, o.n])) };
    const trim = planInventory(planner, { operation: "TRIM" });
    return { planner, state: { ...trim, stock_version: planner.stock_version, lots: lots.map(l => ({ id: l.id, variant_id: variant, condition: l.condition, quantity: l.quantity, cost: costOf(l), acquired_at: l.acquired_at, fifo_tie_id: l.fifo_tie_id, version: l.version, cost_version: l.cost_version })) } };
  }
  async read(variant: string, game?: Game): Promise<State> {
    IdSchema.parse(variant);
    if (game !== undefined) GameSchema.parse(game);
    return this.db.$transaction(async tx => (await this.snapshot(tx, variant, game)).state, { isolationLevel: "RepeatableRead" });
  }
  private allocations(snapshot: { state: State; planner: InventoryState }, body: Body) {
    return planInventory(snapshot.planner, operationOf(body)).allocations.map(a => {
      const lot = snapshot.state.lots.find(l => l.id === a.lot_id)!;
      return { lot_id: lot.id, condition: lot.condition, quantity: a.quantity, cost: lot.cost, expected_lot_version: lot.version, expected_cost_version: lot.cost_version };
    });
  }
  async preview(raw: InventoryPreviewRequest): Promise<InventoryPreview> {
    const input = InventoryPreviewRequestSchema.parse(raw);
    return this.db.$transaction(async tx => {
      const snap = await this.snapshot(tx, input.variant_id);
      if (snap.state.stock_version !== input.expected_stock_version) throw new Error("PREVIEW_STALE");
      const { variant_id, expected_stock_version, ...operation } = input;
      const body: Body = { ...operation, stock_version: expected_stock_version };
      const allocations = this.allocations(snap, body);
      const counts = planInventory(snap.planner, operationOf(body));
      const expires = Date.now() + TOKEN_TTL_MS;
      return { operation: input.operation, variant_id, stock_version: snap.state.stock_version, owned: counts.owned, keep: counts.keep, offered: counts.offered, reserved: counts.reserved, removable: counts.removable, retained: counts.retained, allocations, preview_token: this.sign({ owner: this.actor.user_id, variant_id, body, allocations, expires }), expires_at: new Date(expires).toISOString() };
    }, { isolationLevel: "RepeatableRead" });
  }
  async previewCost(raw: z.infer<typeof CostPreviewSchema>) {
    const input = CostPreviewSchema.parse(raw);
    return this.db.$transaction(async tx => {
      await this.authorize(tx);
      const [lot] = await tx.$queryRawUnsafe<{ variant_id: string }[]>('SELECT variant_id FROM "Lot" WHERE id=$1::uuid AND user_id=$2::uuid', input.lot_id, this.actor.user_id);
      if (!lot) throw new Error("NOT_FOUND");
      const snap = await this.snapshot(tx, lot.variant_id);
      const current = snap.state.lots.find(l => l.id === input.lot_id)!;
      if (snap.state.stock_version !== input.expected_stock_version || current.version !== input.expected_lot_version || current.cost_version !== input.expected_cost_version) throw new Error("PREVIEW_STALE");
      // A same-cost correction is invalid input, not a server fault or a silent
      // no-op: reject it deterministically before any audit row or receipt can
      // be planned. Provenance is part of the cost identity (UNKNOWN / RECORDED_ZERO
      // / RECORDED), so only an identical basis is a no-op.
      if (JSON.stringify(current.cost) === JSON.stringify(input.cost)) throw new Error("VALIDATION");
      if (snap.planner.lots.find(l => l.id === input.lot_id)!.pinned > 0) throw new Error("RESERVED_COST_REVIEW_REQUIRED");
      return { preview_token: this.sign({ owner: this.actor.user_id, variant_id: lot.variant_id, body: costIntent(input), allocations: [], expires: Date.now() + TOKEN_TTL_MS }), reserved_cost_review: false };
    }, { isolationLevel: "RepeatableRead" });
  }
  async add(input: AddLotRequest) {
    // Validate before deriving an intent (also protects direct non-HTTP callers).
    AddLotRequestSchema.parse(input);
    return this.write("InventoryAdd.v1", AddLotRequestSchema, input, input.variant_id, { operation: "ADD", stock_version: input.expected_stock_version, quantity: input.quantity, condition: input.condition, ...costBody(input.cost) });
  }
  async keep(input: KeepRequest) {
    KeepRequestSchema.parse(input);
    return this.write("InventoryKeep.v1", KeepRequestSchema, input, input.variant_id, { operation: "KEEP", stock_version: input.expected_stock_version, keep: input.keep });
  }
  async commit(input: InventoryCommitRequest, expectedOperation?: Operation["operation"]) {
    InventoryCommitRequestSchema.parse(input);
    const token = this.verify(input.preview_token);
    operationOf(token.body);
    if (expectedOperation && token.body.operation !== expectedOperation) throw new Error("FORBIDDEN");
    return this.write("InventoryCommit.v1", InventoryCommitRequestSchema, input, token.variant_id, token.body, token);
  }
  async correct(input: CorrectCostRequest) {
    CorrectCostRequestSchema.parse(input);
    const token = this.verify(input.preview_token);
    if (canonicalPayload(token.body) !== canonicalPayload(costIntent(CostPreviewSchema.parse({ lot_id: input.lot_id, expected_stock_version: input.expected_stock_version, expected_lot_version: input.expected_lot_version, expected_cost_version: input.expected_cost_version, cost: input.cost, reason: input.reason })))) throw new Error("FORBIDDEN");
    return this.write("InventoryCost.v1", CorrectCostRequestSchema, input, token.variant_id, token.body, token);
  }
  private write<Input extends { idempotency_key: string }>(command: string, schema: z.ZodType<Input>, input: Input, variant: string, body: Body, token?: Token) {
    return executeGuarded(this.db, {
      command, schema, identity: { kind: "USER", ...this.actor }, discover: async () => this.plan(variant),
      authorize: tx => this.authorize(tx),
      validateNew: async tx => {
        // Matching committed receipt recovery deliberately precedes expiry/CAS.
        if (token && token.expires <= Date.now()) throw new Error("PREVIEW_EXPIRED");
        if (token && body.operation !== "COST") {
          const snap = await this.snapshot(tx, variant);
          if (snap.state.stock_version !== body.stock_version || canonicalPayload(this.allocations(snap, body)) !== canonicalPayload(token.allocations)) throw new Error("PREVIEW_STALE");
        }
      },
      mutate: async (tx, id) => {
        const [row] = await tx.$queryRawUnsafe<{ plan: Plan }[]>('SELECT plan_inventory_v1($1::jsonb) plan', JSON.stringify(body));
        const plan = row!.plan;
        // Populate typed PG rows directly from the frozen plan: do not round-trip
        // timestamps through Date or bigint cents through floating-point DML.
        if (body.operation === "KEEP") await tx.$executeRawUnsafe('INSERT INTO "KeepOverride" SELECT * FROM jsonb_populate_record(NULL::"KeepOverride",$1::jsonb) ON CONFLICT (user_id,variant_id) DO UPDATE SET keep=EXCLUDED.keep', JSON.stringify(plan.keep));
        if (body.operation === "COST") await tx.$executeRawUnsafe('INSERT INTO "CostCorrection" SELECT * FROM jsonb_populate_record(NULL::"CostCorrection",$1::jsonb)', JSON.stringify(plan.audit));
        if (["REMOVE", "TRIM", "RECLASSIFY"].includes(body.operation)) {
          await tx.$executeRawUnsafe('INSERT INTO "StockAdjustment" SELECT * FROM jsonb_populate_record(NULL::"StockAdjustment",$1::jsonb)', JSON.stringify(plan.audit));
          for (const lot of plan.lots) if (lot.allocation) await tx.$executeRawUnsafe('INSERT INTO "StockAdjustmentAllocation" SELECT * FROM jsonb_populate_record(NULL::"StockAdjustmentAllocation",$1::jsonb)', JSON.stringify(lot.allocation));
        }
        for (const lot of plan.lots) {
          if (!lot.before) await tx.$executeRawUnsafe('INSERT INTO "Lot" SELECT * FROM jsonb_populate_record(NULL::"Lot",$1::jsonb)', JSON.stringify(lot.after));
          else await tx.$executeRawUnsafe('UPDATE "Lot" l SET quantity=p.quantity,unit_cost_cents=p.unit_cost_cents,cost_provenance=p.cost_provenance,cost_version=p.cost_version,version=p.version FROM jsonb_populate_record(NULL::"Lot",$1::jsonb) p WHERE l.id=p.id', JSON.stringify(lot.after));
        }
        await tx.$executeRawUnsafe('UPDATE "StockVersion" SET version=version+1 WHERE user_id=$1::uuid AND variant_id=$2::uuid', this.actor.user_id, variant);
        await tx.$executeRawUnsafe('INSERT INTO "Outbox"(id,event_type,payload,effect_type,effect_id,event_ordinal,status,attempts) VALUES ($1::uuid,\'InventoryChanged\',\'{}\',\'Inventory\',$1::uuid,0,\'PENDING\',0)', id);
        return { resource_kind: "Inventory", resource_id: id, result_version: body.stock_version + 1, outcome: "ACCEPTED" };
      },
      project: async tx => (await this.snapshot(tx, variant)).state,
    }, input.idempotency_key, input);
  }
  private sign(token: Token) {
    const payload = Buffer.from(JSON.stringify(token)).toString("base64url");
    return `${payload}.${createHmac("sha256", this.key).update(payload).digest("base64url")}`;
  }
  private verify(token: string): Token {
    try {
      const parts = token.split(".");
      if (parts.length !== 2) throw new Error();
      const [payload, mac] = parts as [string, string];
      const expected = createHmac("sha256", this.key).update(payload).digest();
      const actual = Buffer.from(mac, "base64url");
      if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) throw new Error();
      const parsed = JSON.parse(Buffer.from(payload, "base64url").toString()) as Token;
      if (parsed.owner !== this.actor.user_id || !IdSchema.safeParse(parsed.variant_id).success || !Number.isSafeInteger(parsed.expires)) throw new Error();
      return parsed;
    } catch { throw new Error("FORBIDDEN"); }
  }
}
