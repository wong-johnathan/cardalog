import "server-only";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { PrismaClient } from "../generated/prisma/client";
import { executeGuarded } from "../transactions/kernel";
import type { LockPlan, Tx } from "../transactions/locks";

// Internal due-transfer worker (auto-transfer.v1). No public endpoint. Completes
// PENDING reservations whose due_at has elapsed, using the SAME guarded COMPLETE
// recipe as a buyer confirm (enter_worker_v1 + complete bundle), decided by the
// database row lock + conditional PENDING->PROCESSING update — never a pre-read.
// Idempotency keys are stable per reservation so a retry recovers the receipt.

export const DUE_COMMAND = "DueTransfer.v1";
const LEASE_SECONDS = 60;
const BATCH = 100;
const DueSchema = z.strictObject({ reservation_id: z.uuid() });

export type DueTransferResult = Readonly<{
  scanned: number; claimed: number; completed: number; already_terminal: number; failed: number;
}>;

type ReservationRow = { seller: string; buyer: string; variant: string; listing: string; status: string };

export async function runDueTransfers(db: PrismaClient): Promise<DueTransferResult> {
  const due = await db.$queryRawUnsafe<{ id: string }[]>(
    `SELECT r.id FROM "Reservation" r
      WHERE r.status='PENDING' AND (r.due_at<=clock_timestamp() OR EXISTS(
        SELECT 1 FROM "User" u WHERE u.id IN (r.seller_id,r.buyer_id) AND u.disabled_at IS NOT NULL
      )) ORDER BY r.due_at,r.id LIMIT $1::int`, BATCH,
  );
  let claimed = 0, completed = 0, already_terminal = 0, failed = 0;
  for (const { id } of due) {
    let claim: { job_id: string; run_id: string; fence: string } | undefined;
    try {
      const [disabled] = await db.$queryRawUnsafe<{ id: string }[]>(
        'SELECT u.id FROM "User" u JOIN "Reservation" r ON u.id IN (r.seller_id,r.buyer_id) WHERE r.id=$1::uuid AND u.disabled_at IS NOT NULL ORDER BY u.id LIMIT 1', id,
      );
      if (disabled) {
        await cleanupDisabled(db, id, disabled.id);
        already_terminal += 1; // terminal without a transfer (not a completion)
        continue;
      }
      const [prior] = await db.$queryRawUnsafe<{ expired: boolean; attempts: number; status: string }[]>(
        'SELECT lease_until<=clock_timestamp() expired,attempts,status FROM "WorkerJob" WHERE kind=\'auto-transfer\' AND source=$1::text ORDER BY started_at DESC LIMIT 1', id,
      );
      if (prior && (!prior.expired || prior.status !== "RUNNING")) continue;
      // DATA_DESIGN §186-187: at most five automatic attempts. Exhaustion
      // retains PENDING pins; no blind release or unbounded takeover loop.
      if (prior && prior.attempts >= 5) { failed += 1; continue; }
      [claim] = await db.$queryRawUnsafe<{ job_id: string; run_id: string; fence: string }[]>(
        prior
          ? 'SELECT job_id,run_id,fence::text FROM takeover_job_v1(\'auto-transfer\',$1::text,$2::int)'
          : 'SELECT job_id,run_id,fence::text FROM claim_job_v1(\'auto-transfer\',$1::text,$2::int)', id, LEASE_SECONDS,
      );
      if (!claim) continue; // another worker already holds the lease for this partition.
      claimed += 1;
      await completeDue(db, id, claim);
      completed += 1;
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      if (message === "DEAL_CHANGED" || message === "NOT_FOUND") already_terminal += 1;
      else {
        failed += 1;
        if (claim) {
          // Separate job-only guarded transaction AFTER domain rollback. Never
          // persist exception text (it may contain SQL, identity or money).
          // An unavailable primary/stale fence cannot be acknowledged as saved;
          // leave the lease for restart, reporting the attempt as failed.
          try {
            await db.$queryRawUnsafe('SELECT record_job_failure_v1($1::uuid,$2::uuid,$3::bigint,$4::text)::text', claim.job_id, claim.run_id, claim.fence, "COMPLETION_FAILED");
          } catch { /* no durable acknowledgement; existing lease fences retry */ }
        }
      }
    }
  }
  // Consume only completed handovers. The owner-only database helper locks each
  // disabled subject and retains authority while any affected PENDING row
  // remains, so a bounded/failed sweep is safely resumable.
  await db.$queryRawUnsafe('SELECT finish_cleanup_handover_v1($1::int)::int', BATCH);
  return { scanned: due.length, claimed, completed, already_terminal, failed };
}

async function completeDue(db: PrismaClient, reservationId: string, claim: { job_id: string; run_id: string; fence: string }) {
  return executeGuarded(db, {
    command: DUE_COMMAND,
    schema: DueSchema,
    identity: { kind: "WORKER", service_name: "auto-transfer.v1", job: { id: claim.job_id, run_id: claim.run_id, fence: claim.fence }, checkCapability: async () => {} },
    discover: async (tx): Promise<LockPlan> => {
      const r = await readReservation(tx, reservationId);
      const lots = await tx.$queryRawUnsafe<{ lot_id: string }[]>('SELECT a.lot_id FROM "ReservationAllocation" a JOIN "Reservation" x ON x.current_revision_id=a.revision_id AND x.id=a.reservation_id WHERE a.reservation_id=$1::uuid', reservationId);
      return { kind: "COMPLETE", seller: r.seller, buyer: r.buyer, variant: r.variant, listing_ids: [r.listing], reservation_ids: [reservationId], lot_ids: lots.map((l) => l.lot_id) };
    },
    authorize: async () => {},
    validateNew: async (tx) => {
      // No early transfer: due_at must have elapsed under the held locks.
      const [row] = await tx.$queryRawUnsafe<{ due: boolean }[]>('SELECT due_at<=clock_timestamp() due FROM "Reservation" WHERE id=$1::uuid', reservationId);
      if (!row || !row.due) throw new Error("DEAL_CHANGED");
    },
    mutate: async (tx, id) => {
      const outcome = await completeBundle(tx, id, reservationId, "DUE_TRANSFER");
      await tx.$executeRawUnsafe('UPDATE "WorkerJob" SET cursor=\'done\',accepted_count=accepted_count+1 WHERE id=$1::uuid', claim.job_id);
      return outcome;
    },
    project: async (tx) => {
      const [row] = await tx.$queryRawUnsafe<{ status: string }[]>('SELECT status FROM "Reservation" WHERE id=$1::uuid', reservationId);
      return { status: row?.status ?? "COMPLETED" };
    },
  }, `due-transfer:${reservationId}`, { reservation_id: reservationId });
}

async function readReservation(tx: Tx, reservationId: string): Promise<ReservationRow> {
  const [r] = await tx.$queryRawUnsafe<ReservationRow[]>('SELECT seller_id seller,buyer_id buyer,variant_id variant,listing_id listing,status FROM "Reservation" WHERE id=$1::uuid', reservationId);
  if (!r) throw new Error("NOT_FOUND");
  return r;
}

// Existing cleanup recipe independently checks subject capability and disabled
// state, locking only that subject. No counterpart User lock or stock replay.
async function cleanupDisabled(db: PrismaClient, reservationId: string, disabled: string) {
  return executeGuarded(db, {
    command: "DueDisabledCleanup.v1", schema: DueSchema,
    identity: { kind: "WORKER", service_name: "disable-cleanup.v1", checkCapability: async () => {} },
    discover: async (tx): Promise<LockPlan> => {
      const r=await readReservation(tx,reservationId);
      return {kind:"DISABLE_CLEANUP",disabled,seller:r.seller,buyer:r.buyer,variant:r.variant,listing_ids:[r.listing],reservation_ids:[reservationId],lot_ids:[]};
    },
    authorize: async () => {}, validateNew: async () => {},
    mutate: async (tx,id) => {
      const r=await readReservation(tx,reservationId);
      const rows=await tx.$queryRawUnsafe<{version:number}[]>('UPDATE "Reservation" SET status=\'CANCELLED\',cancellation_reason=\'DISABLED_PARTY\',version=version+1 WHERE id=$1::uuid AND status=\'PENDING\' RETURNING version',reservationId);
      if(!rows.length) throw new Error("DEAL_CHANGED");
      await tx.$executeRawUnsafe('UPDATE "StockVersion" SET version=version+1 WHERE user_id=$1::uuid AND variant_id=$2::uuid',r.seller,r.variant);
      await tx.$executeRawUnsafe('INSERT INTO "Outbox" VALUES ($1::uuid,\'Cancelled\',\'{}\',\'Reservation\',$2::uuid,0,\'PENDING\',0)',id,reservationId);
      return {resource_kind:"Reservation",resource_id:reservationId,result_version:rows[0]!.version,outcome:"CANCELLED"};
    },
    project: async (tx) => ({status:(await readReservation(tx,reservationId)).status}),
  },`disabled-transfer:${reservationId}`,{reservation_id:reservationId});
}

// Canonical terminal bundle: identical DML to the buyer-confirm path. The
// conditional PENDING->PROCESSING update is the database-decided transition.
async function completeBundle(tx: Tx, id: string, reservationId: string, completedCause: string) {
  const begun = await tx.$queryRawUnsafe<{ id: string }[]>('UPDATE "Reservation" SET status=\'PROCESSING\' WHERE id=$1::uuid AND status=\'PENDING\' RETURNING id', reservationId);
  if (!begun.length) throw new Error("DEAL_CHANGED");
  const parties = await readReservation(tx, reservationId);
  const allocations = await tx.$queryRawUnsafe<{ id: string; lot_id: string; variant_id: string; condition: string; quantity: number; source_unit_cost_cents: string | null; cost_provenance: string; effective_unit_cost_cents: string; defaulted: boolean }[]>(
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
