import "server-only";
import { createHmac, timingSafeEqual } from "node:crypto";
import type { PrismaClient } from "../generated/prisma/client";
import { executeGuarded, type GuardedDefinition } from "../transactions/kernel";
import type { LockPlan, Tx } from "../transactions/locks";
import type { AddLotRequest, CorrectCostRequest, InventoryCommitRequest, InventoryPreview, InventoryPreviewRequest, KeepRequest, PrivateLot } from "../../contracts/inventory";
import { planInventory, type LotState } from "./planner";

export type InventoryActor = Readonly<{ user_id: string; session_id: string }>;
type Condition = "NM" | "LP" | "MP" | "HP" | "DAMAGED";
type Money = { amount_cents: string; currency: "USD" };
type Cost = { unit_cost: Money | null; cost_provenance: "UNKNOWN" | "RECORDED_ZERO" | "RECORDED" };
type Body = { operation: string; stock_version: number; quantity?: number; condition?: string; to_condition?: string; cost_cents?: string | null; provenance?: string; lot_id?: string; lot_version?: number; cost_version?: number; reason?: string; keep?: number | null };
type PlanRow = { lots: { before: Record<string, unknown> | null; after: Record<string, unknown>; allocation: Record<string, unknown> | null }[]; operation: string; keep?: { keep: number | null }; audit: Record<string, unknown> };

const TOKEN_TTL_MS = 15 * 60 * 1000;

export type State = Readonly<{
  stock_version: number; keep: number; lots: readonly PrivateLot[];
  owned: number; offered: number; reserved: number; removable: number; retained: number;
}>;

function costOf(row: { unit_cost_cents: string | null; cost_provenance: string }): Cost {
  return { unit_cost: row.unit_cost_cents === null ? null : { amount_cents: row.unit_cost_cents, currency: "USD" }, cost_provenance: row.cost_provenance as Cost["cost_provenance"] };
}
function costCents(cost: Cost | undefined): [string | null, "UNKNOWN" | "RECORDED_ZERO" | "RECORDED"] {
  if (!cost || cost.unit_cost === null) return [null, "UNKNOWN"];
  return [cost.unit_cost.amount_cents, cost.cost_provenance];
}

export class InventoryService {
  constructor(private readonly db: PrismaClient, private readonly actor: InventoryActor, private readonly key: Buffer) {}
  private run<Input, Current>(definition: GuardedDefinition<Input, Current>, rawKey: string, input: Input) {
    return executeGuarded(this.db, definition, rawKey, input);
  }
  private plan(variant: string): LockPlan {
    return { kind: "INVENTORY", owner: this.actor.user_id, variant, listing_ids: [], reservation_ids: [], lot_ids: [] };
  }
  private identity() {
    return { kind: "USER" as const, user_id: this.actor.user_id, session_id: this.actor.session_id };
  }
  private async readState(tx: Tx, variant: string): Promise<State> {
    const lots = await tx.$queryRawUnsafe<{ id: string; condition: string; quantity: number; unit_cost_cents: string | null; cost_provenance: string; acquired_at: Date; fifo_tie_id: string; version: number; cost_version: number }[]>(
      'SELECT id,condition,quantity,unit_cost_cents::text,cost_provenance,acquired_at,fifo_tie_id,version,cost_version FROM "Lot" WHERE user_id=$1::uuid AND variant_id=$2::uuid ORDER BY acquired_at,fifo_tie_id,id', this.actor.user_id, variant);
    const [stock] = await tx.$queryRawUnsafe<{ version: number }[]>('SELECT version FROM "StockVersion" WHERE user_id=$1::uuid AND variant_id=$2::uuid', this.actor.user_id, variant);
    const [keepRow] = await tx.$queryRawUnsafe<{ keep: number | null }[]>('SELECT keep FROM "KeepOverride" WHERE user_id=$1::uuid AND variant_id=$2::uuid', this.actor.user_id, variant);
    const [policy] = await tx.$queryRawUnsafe<{ keep_default: number | null }[]>(
      'SELECT COALESCE(p.keep_default, CASE WHEN v.finish=\'NORMAL\' THEN 4 ELSE 1 END) keep_default FROM "Variant" v JOIN "Printing" pr ON pr.id=v.printing_id JOIN "Card" ca ON ca.id=pr.card_id LEFT JOIN "VariantPolicy" p ON p.user_id=$1::uuid AND p.game_code=ca.game_code WHERE v.id=$2::uuid', this.actor.user_id, variant);
    const keep = keepRow?.keep ?? policy?.keep_default ?? 4;
    const owned = lots.reduce((s, l) => s + l.quantity, 0);
    const [offered] = await tx.$queryRawUnsafe<{ n: number }[]>('SELECT COALESCE(SUM(quantity),0)::int n FROM "Listing" WHERE seller_id=$1::uuid AND variant_id=$2::uuid AND status=\'ACTIVE\'', this.actor.user_id, variant);
    const [reserved] = await tx.$queryRawUnsafe<{ n: number }[]>('SELECT COALESCE(SUM(r.quantity),0)::int n FROM "Reservation" r WHERE r.seller_id=$1::uuid AND r.variant_id=$2::uuid AND r.status IN (\'PENDING\',\'PROCESSING\')', this.actor.user_id, variant);
    const pinned = await tx.$queryRawUnsafe<{ lot_id: string; n: number }[]>('SELECT p.lot_id, SUM(p.quantity)::int n FROM "ReservationAllocation" p JOIN "Reservation" r ON r.id=p.reservation_id AND r.current_revision_id=p.revision_id WHERE r.seller_id=$1::uuid AND r.variant_id=$2::uuid AND r.status IN (\'PENDING\',\'PROCESSING\') GROUP BY p.lot_id', this.actor.user_id, variant);
    const offeredBy = await tx.$queryRawUnsafe<{ condition: string; n: number }[]>('SELECT condition, SUM(quantity)::int n FROM "Listing" WHERE seller_id=$1::uuid AND variant_id=$2::uuid AND status=\'ACTIVE\' GROUP BY condition', this.actor.user_id, variant);
    const owned0 = owned;
    return { stock_version: stock?.version ?? 0, keep, lots: lots.map(l => ({ id: l.id, variant_id: variant, condition: l.condition as Condition, quantity: l.quantity, cost: costOf(l), acquired_at: l.acquired_at.toISOString(), fifo_tie_id: l.fifo_tie_id, version: l.version, cost_version: l.cost_version })) as unknown as readonly PrivateLot[], owned: owned0, offered: offered?.n ?? 0, reserved: reserved?.n ?? 0, removable: Math.max(0, owned0 - keep), retained: Math.max(0, Math.min(keep, owned0)) };
  }
  async read(variant: string): Promise<State> {
    return this.run<{}, State>({
      command: "InventoryRead.v1", schema: {} as never, identity: this.identity(), discover: async () => this.plan(variant),
      authorize: async () => {}, validateNew: async () => {},
      mutate: async () => ({ resource_kind: "Inventory", resource_id: this.actor.user_id, result_version: 0, outcome: "READ" }),
      project: async (tx) => this.readState(tx, variant),
    }, `read-${variant}`, {});
  }
  async add(input: AddLotRequest) {
    const [cost_cents, provenance] = costCents(input.cost);
    return this.run({
      command: "InventoryAdd.v1", schema: {} as never, identity: this.identity(), discover: async () => this.plan(input.variant_id),
      authorize: async () => {}, validateNew: async () => {},
      mutate: async (tx, id) => {
        const body: Body = { operation: "ADD", stock_version: input.expected_stock_version, quantity: input.quantity, condition: input.condition, cost_cents, provenance };
        const rows = await tx.$queryRawUnsafe<{ plan_inventory_v1: PlanRow }[]>('SELECT plan_inventory_v1($1::jsonb) AS plan_inventory_v1', body);
        for (const lot of rows[0]!.plan_inventory_v1.lots) await this.applyLot(tx, lot);
        return this.finish(tx, id, input.expected_stock_version);
      },
      project: async (tx) => this.readState(tx, input.variant_id),
    }, input.idempotency_key, input);
  }
  async keep(input: KeepRequest) {
    return this.run({
      command: "InventoryKeep.v1", schema: {} as never, identity: this.identity(), discover: async () => this.plan(input.variant_id),
      authorize: async () => {}, validateNew: async () => {},
      mutate: async (tx, id) => {
        const body: Body = { operation: "KEEP", stock_version: input.expected_stock_version, keep: input.keep };
        const rows = await tx.$queryRawUnsafe<{ plan_inventory_v1: PlanRow }[]>('SELECT plan_inventory_v1($1::jsonb) AS plan_inventory_v1', body);
        const keep = rows[0]!.plan_inventory_v1.keep!.keep;
        await tx.$executeRawUnsafe('INSERT INTO "KeepOverride"(user_id,variant_id,keep) VALUES ($1::uuid,$2::uuid,$3) ON CONFLICT (user_id,variant_id) DO UPDATE SET keep=EXCLUDED.keep', this.actor.user_id, input.variant_id, keep);
        return this.finish(tx, id, input.expected_stock_version);
      },
      project: async (tx) => this.readState(tx, input.variant_id),
    }, input.idempotency_key, input);
  }
  async preview(input: InventoryPreviewRequest): Promise<InventoryPreview> {
    const state = await this.read(input.variant_id);
    const op = input.operation === "TRIM" ? { operation: "TRIM" as const } : input.operation === "REMOVE" ? { operation: "REMOVE" as const, condition: input.condition, quantity: input.quantity } : { operation: "RECLASSIFY" as const, condition: input.condition, to_condition: input.to_condition, quantity: input.quantity };
    const body: Body = { ...(input.operation === "TRIM" ? { operation: "TRIM" } : input.operation === "REMOVE" ? { operation: "REMOVE", condition: input.condition, quantity: input.quantity } : { operation: "RECLASSIFY", condition: input.condition, quantity: input.quantity, to_condition: input.to_condition }), stock_version: input.expected_stock_version, variant_id: input.variant_id };
    const token = this.sign(body);
    void op;
    return {
      operation: input.operation, variant_id: input.variant_id, stock_version: state.stock_version,
      owned: state.owned, keep: state.keep, offered: state.offered, reserved: state.reserved,
      removable: state.removable, retained: state.retained,
      allocations: planInventory(this.toPlanState(state), op).allocations.map(a => ({ lot_id: a.lot_id, condition: state.lots.find(l => l.id === a.lot_id)?.condition ?? "NM", quantity: a.quantity, cost: state.lots.find(l => l.id === a.lot_id)?.cost ?? { unit_cost: null, cost_provenance: "UNKNOWN" }, expected_lot_version: state.lots.find(l => l.id === a.lot_id)?.version ?? 0, expected_cost_version: state.lots.find(l => l.id === a.lot_id)?.cost_version ?? 0 })),
      preview_token: token, expires_at: new Date(Date.now() + TOKEN_TTL_MS).toISOString(),
    };
  }
  async commit(input: InventoryCommitRequest) {
    const body = this.verify(input.preview_token);
    return this.run({
      command: "InventoryCommit.v1", schema: {} as never, identity: this.identity(), discover: async () => this.plan(body.variant_id),
      authorize: async () => {}, validateNew: async () => {},
      mutate: async (tx, id) => {
        const rows = await tx.$queryRawUnsafe<{ plan_inventory_v1: PlanRow }[]>('SELECT plan_inventory_v1($1::jsonb) AS plan_inventory_v1', body);
        const p = rows[0]!.plan_inventory_v1;
        if (p.operation === "REMOVE" || p.operation === "TRIM" || p.operation === "RECLASSIFY") {
          const a = p.audit;
          await tx.$executeRawUnsafe('INSERT INTO "StockAdjustment"(id,user_id,kind,reason,actor_id,created_at,created_receipt_id) VALUES ($1,$2,$3,$4,$5,$6,$7)', a.id, a.user_id, a.kind, a.reason, a.actor_id, a.created_at, a.created_receipt_id);
          for (const lot of p.lots) if (lot.allocation) await tx.$executeRawUnsafe('INSERT INTO "StockAdjustmentAllocation"(adjustment_id,lot_id,variant_id,condition,quantity,source_unit_cost_cents,cost_provenance) VALUES ($1,$2,$3,$4,$5,$6,$7)', lot.allocation.adjustment_id, lot.allocation.lot_id, lot.allocation.variant_id, lot.allocation.condition, lot.allocation.quantity, lot.allocation.source_unit_cost_cents, lot.allocation.cost_provenance);
        }
        for (const lot of p.lots) await this.applyLot(tx, lot);
        return this.finish(tx, id, body.stock_version);
      },
      project: async (tx) => this.readState(tx, body.variant_id),
    }, input.idempotency_key, input);
  }
  async previewCost(input: Omit<CorrectCostRequest, "preview_token" | "idempotency_key">): Promise<{ preview_token: string; reserved_cost_review: boolean }> {
    const body: Body = { operation: "COST", stock_version: input.expected_stock_version, lot_id: input.lot_id, lot_version: input.expected_lot_version, cost_version: input.expected_cost_version, cost_cents: costCents(input.cost)[0], provenance: costCents(input.cost)[1], reason: input.reason };
    try {
      await this.run({
        command: "InventoryCost.v1", schema: {} as never, identity: this.identity(), discover: async () => this.plan(input.lot_id ? await this.lotVariant(input.lot_id) : input.lot_id),
        authorize: async () => {}, validateNew: async () => {},
        mutate: async () => ({ resource_kind: "Inventory", resource_id: input.lot_id, result_version: 0, outcome: "PREVIEW" }),
        project: async () => ({ preview_token: this.sign(body), reserved_cost_review: false }),
      }, `preview-cost-${input.lot_id}`, input as never);
    } catch (error) {
      if (error instanceof Error && error.message === "RESERVED_COST_REVIEW_REQUIRED") return { preview_token: this.sign(body), reserved_cost_review: true };
      throw error;
    }
    return { preview_token: this.sign(body), reserved_cost_review: false };
  }
  async correct(input: CorrectCostRequest) {
    const body = this.verifyCost(input);
    return this.run({
      command: "InventoryCost.v1", schema: {} as never, identity: this.identity(), discover: async () => this.plan(body.variant_id),
      authorize: async () => {}, validateNew: async () => {},
      mutate: async (tx, id) => {
        const rows = await tx.$queryRawUnsafe<{ plan_inventory_v1: PlanRow }[]>('SELECT plan_inventory_v1($1::jsonb) AS plan_inventory_v1', body);
        const p = rows[0]!.plan_inventory_v1;
        const a = p.audit;
        await tx.$executeRawUnsafe('INSERT INTO "CostCorrection"(id,lot_id,before_cents,after_cents,before_provenance,after_provenance,prior_cost_version,reason,actor_id,created_at,created_receipt_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)', a.id, a.lot_id, a.before_cents, a.after_cents, a.before_provenance, a.after_provenance, a.prior_cost_version, a.reason, a.actor_id, a.created_at, a.created_receipt_id);
        for (const lot of p.lots) await this.applyLot(tx, lot);
        return this.finish(tx, id, body.stock_version);
      },
      project: async (tx) => this.readState(tx, body.variant_id),
    }, input.idempotency_key, input);
  }
  private async lotVariant(lotId: string): Promise<string> {
    const rows = await this.db.$queryRawUnsafe<{ variant_id: string }[]>('SELECT variant_id::text FROM "Lot" WHERE id=$1::uuid AND user_id=$2::uuid', lotId, this.actor.user_id);
    if (!rows[0]) throw new Error("NOT_FOUND");
    return rows[0].variant_id;
  }
  private toPlanState(state: State) {
    return { stock_version: state.stock_version, keep: state.keep, lots: state.lots as readonly LotState[], offered: {} };
  }
  private async applyLot(tx: Tx, lot: { before: Record<string, unknown> | null; after: Record<string, unknown>; allocation: Record<string, unknown> | null }) {
    const a = lot.after;
    if (lot.before === null) {
      await tx.$executeRawUnsafe('INSERT INTO "Lot"(id,user_id,variant_id,condition,quantity,unit_cost_cents,cost_provenance,cost_version,acquired_at,fifo_tie_id,source_tx_id,version) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)', a.id, a.user_id, a.variant_id, a.condition, a.quantity, a.unit_cost_cents, a.cost_provenance, a.cost_version, a.acquired_at, a.fifo_tie_id, a.source_tx_id, a.version);
    } else {
      await tx.$executeRawUnsafe('UPDATE "Lot" SET quantity=$1,unit_cost_cents=$2,cost_provenance=$3,cost_version=$4,version=$5 WHERE id=$6', a.quantity, a.unit_cost_cents, a.cost_provenance, a.cost_version, a.version, a.id);
    }
  }
  private async finish(tx: Tx, id: string, stockVersion: number, variant?: string) {
    if (variant) await tx.$executeRawUnsafe('UPDATE "StockVersion" SET version=version+1 WHERE user_id=$1::uuid AND variant_id=$2::uuid', this.actor.user_id, variant);
    await tx.$executeRawUnsafe('INSERT INTO "Outbox" VALUES ($1::uuid,\'InventoryChanged\',\'{}\',\'Inventory\',$1::uuid,0,\'PENDING\',0)', id);
    return { resource_kind: "Inventory", resource_id: id, result_version: stockVersion + 1, outcome: "ACCEPTED" } as const;
  }
  private sign(body: Body): string {
    const payload = Buffer.from(JSON.stringify(body)).toString("base64url");
    const mac = createHmac("sha256", this.key).update(payload).digest("base64url");
    return `${payload}.${mac}`;
  }
  private verify(token: string): Body & { variant_id: string } {
    const [payload, mac] = token.split(".");
    if (!payload || !mac) throw new Error("FORBIDDEN");
    const expected = createHmac("sha256", this.key).update(payload).digest();
    const actual = Buffer.from(mac, "base64url");
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) throw new Error("FORBIDDEN");
    const body = JSON.parse(Buffer.from(payload, "base64url").toString()) as Body & { variant_id: string };
    if (body.operation === "COST") throw new Error("FORBIDDEN");
    return body;
  }
  private verifyCost(input: CorrectCostRequest): Body & { variant_id: string } {
    const [payload] = input.preview_token.split(".");
    if (!payload) throw new Error("FORBIDDEN");
    const expected = createHmac("sha256", this.key).update(payload).digest();
    const actual = Buffer.from(input.preview_token.split(".")[1] ?? "", "base64url");
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) throw new Error("FORBIDDEN");
    const body = JSON.parse(Buffer.from(payload, "base64url").toString()) as Body;
    return { ...body, variant_id: body.variant_id ?? this.actor.user_id };
  }
}
