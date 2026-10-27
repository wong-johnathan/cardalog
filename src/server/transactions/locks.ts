import "server-only";
import type { Prisma } from "../generated/prisma/client";

export type Tx = Prisma.TransactionClient;
type Rows = Readonly<{ listing_ids: readonly string[]; reservation_ids: readonly string[]; lot_ids: readonly string[] }>;
export type LockPlan = Rows & (
  | { kind: "OWNER"; owner: string; variant: string }
  | { kind: "INVENTORY"; owner: string; variant: string }
  | { kind: "COMPLETE"; seller: string; buyer: string; variant: string }
  | { kind: "DEAL"; seller: string; buyer: string; variant: string; new_revision_id?: string }
  | { kind: "COST_RECONCILE"; seller: string; variant: string }
  | { kind: "DISABLE_CLEANUP"; disabled: string; seller: string; buyer: string; variant: string }
  | { kind: "ADJUST"; seller: string; buyer: string; variant: string }
  | { kind: "CANCEL"; seller: string; buyer: string; variant: string }
  | { kind: "FINANCIAL_CORRECTION"; seller: string; variant: string; ledger_entry_id: string }
  | { kind: "MESSAGE"; seller: string; buyer: string; variant: string; listing: string; conversation_id: string | null }
  | { kind: "TRUST"; reviewer: string; other: string; variant: string | null; target: string }
  | { kind: "REPORT"; reporter: string; variant: string | null }
  | { kind: "MODERATION"; operator: string; report_id: string; variant: string | null }
);
export function lockScopes(plan: LockPlan) {
  if ((plan.kind === "DEAL" || plan.kind === "COMPLETE" || plan.kind === "DISABLE_CLEANUP" || plan.kind === "ADJUST" || plan.kind === "CANCEL") && plan.seller === plan.buyer) throw new Error("INVALID_PARTIES");
  if (plan.kind === "DISABLE_CLEANUP" && plan.disabled !== plan.seller && plan.disabled !== plan.buyer) throw new Error("INVALID_DISABLED_SCOPE");
  const users = plan.kind === "OWNER" || plan.kind === "INVENTORY" ? [plan.owner]
    : plan.kind === "COST_RECONCILE" || plan.kind === "FINANCIAL_CORRECTION" ? [plan.seller]
    : plan.kind === "DISABLE_CLEANUP" ? [plan.disabled]
    : plan.kind === "MESSAGE" ? [plan.seller, plan.buyer]
    : plan.kind === "TRUST" ? [plan.reviewer, plan.other]
    : plan.kind === "REPORT" ? [plan.reporter]
    : plan.kind === "MODERATION" ? [plan.operator]
    : [plan.seller, plan.buyer];
  const owners = plan.kind === "COMPLETE" ? [plan.seller,plan.buyer] : plan.kind === "OWNER" || plan.kind === "INVENTORY" ? [plan.owner]
    : plan.kind === "MESSAGE" || plan.kind === "TRUST" || plan.kind === "REPORT" || plan.kind === "MODERATION" ? [] : [plan.seller];
  return { users: [...new Set(users)].sort(), stocks: [...new Set(owners)].sort().map((owner) => ({ owner, variant: plan.variant })) };
}
export async function lockUsers(tx: Tx, plan: LockPlan) {
  const { users } = lockScopes(plan);
  const rows = await tx.$queryRawUnsafe<{ id: string; disabled_at: Date | null }[]>(
    'SELECT id,disabled_at FROM "User" WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE', users);
  if (rows.length !== users.length) throw new Error("NOT_FOUND");
  // Cleanup is internal and explicitly allowed to lock its already-disabled subject.
  if (plan.kind !== "DISABLE_CLEANUP" && rows.some((row) => row.disabled_at !== null)) throw new Error("FORBIDDEN");
}
export async function lockStockAndRows(tx: Tx, plan: LockPlan) {
  const { stocks } = lockScopes(plan);
  // Lock all advisory scopes first, then all StockVersion rows, before any domain row.
  for (const stock of stocks) {
    await tx.$queryRawUnsafe('SELECT pg_advisory_xact_lock(hashtextextended($1,0))::text', `${stock.owner}:${stock.variant}`);
  }
  for (const stock of stocks) {
    await tx.$executeRawUnsafe('INSERT INTO "StockVersion"(user_id,variant_id,version) VALUES ($1::uuid,$2::uuid,0) ON CONFLICT DO NOTHING', stock.owner,stock.variant);
    await tx.$queryRawUnsafe('SELECT version FROM "StockVersion" WHERE user_id=$1::uuid AND variant_id=$2::uuid FOR UPDATE', stock.owner,stock.variant);
  }
  for (const [table, ids] of [["Listing",plan.listing_ids],["Reservation",plan.reservation_ids]] as const) {
    // Table identifiers are closed constants, values always bound parameters.
    const rows = await tx.$queryRawUnsafe<{ id: string }[]>(`SELECT id FROM "${table}" WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE`, [...new Set(ids)]);
    if (rows.length !== new Set(ids).size) throw new Error("NOT_FOUND");
  }
  const lots = await tx.$queryRawUnsafe<{ id: string }[]>('SELECT id FROM "Lot" WHERE id=ANY($1::uuid[]) ORDER BY acquired_at,fifo_tie_id,id FOR UPDATE', [...new Set(plan.lot_ids)]);
  if (lots.length !== new Set(plan.lot_ids).size) throw new Error("NOT_FOUND");
}
