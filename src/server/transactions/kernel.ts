import "server-only";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { z } from "zod";
import type { PrismaClient } from "../generated/prisma/client";
import { canonicalPayload, IdempotencyKeySchema } from "../../contracts/common";
import { AcceptedEffectSchema, type AcceptedEffect } from "../../contracts/domain/mutations";
import { type LockPlan, type Tx } from "./locks";

export type { AcceptedEffect } from "../../contracts/domain/mutations";
export type Identity = Readonly<{ kind: "USER"; user_id: string; session_id: string }> |
  Readonly<{ kind: "WORKER"; service_name: "auto-transfer.v1" | "disable-cleanup.v1" | "ingestion.v1" | "deletion.v1";
    job?: Readonly<{id:string;run_id:string;fence:string}>; checkCapability: (tx: Tx) => Promise<void> }>;
export type GuardedDefinition<Input, Current> = Readonly<{
  command: string; schema: z.ZodType<Input>; identity: Identity;
  // Server-defined functions only; none of this configuration comes from request JSON.
  discover: (tx: Tx, input: Input) => Promise<LockPlan>;
  authorize: (tx: Tx, input: Input) => Promise<void>;
  validateNew: (tx: Tx, input: Input) => Promise<void>;
  mutate: (tx: Tx, receiptId: string, input: Input) => Promise<AcceptedEffect>;
  // Must re-read authoritative business truth and return only currently authorized fields.
  project: (tx: Tx, accepted: AcceptedEffect, input: Input) => Promise<Current>;
}>;
type Receipt = AcceptedEffect & { id: string; payload_hash: string };
export class UnknownCommit extends Error {
  constructor() { super("UNKNOWN_COMMIT: checking authoritative outcome; retry/status with SAME command and key only"); }
}
const definiteRollbacks = new WeakMap<object, string>();
const idempotencyConflicts = new WeakSet<object>();
export function markDefiniteRollback<T>(error: T, code = error instanceof Error ? error.message : "TRANSACTION_ROLLED_BACK"): T {
  if ((typeof error === "object" && error !== null) || typeof error === "function") definiteRollbacks.set(error, code);
  return error;
}
export function definiteRollbackCode(error: unknown): string | undefined {
  return ((typeof error === "object" && error !== null) || typeof error === "function") ? definiteRollbacks.get(error) : undefined;
}
export function isIdempotencyConflict(error: unknown): boolean {
  return ((typeof error === "object" && error !== null) || typeof error === "function") && idempotencyConflicts.has(error);
}
function idempotencyConflict(): Error {
  const error = new Error("IDEMPOTENCY_CONFLICT");
  idempotencyConflicts.add(error);
  return error;
}
export function payloadHash(command: string, validated: unknown) {
  return createHash("sha256").update(canonicalPayload({ encoding: "cardalog.typed-json.v1", command, payload: validated })).digest("hex");
}

async function findReceipt(tx: Tx, principalId: string, command: string, key: string) {
  const rows = await tx.$queryRawUnsafe<Receipt[]>('SELECT id,payload_hash,resource_kind,resource_id,result_version,outcome FROM "MutationReceipt" WHERE principal_id=$1::uuid AND command=$2 AND client_key=$3',principalId,command,key);
  return rows[0];
}
function sqlstate(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return;
  const e = error as { code?: string; meta?: { code?: string; driverAdapterError?: { cause?: { originalCode?: string } } }; cause?: unknown };
  return e.meta?.code ?? e.meta?.driverAdapterError?.cause?.originalCode ?? (e.code?.match(/^[0-9A-Z]{5}$/) && !e.code.startsWith("P") ? e.code : sqlstate(e.cause));
}
export async function executeGuarded<Input, Current>(db: PrismaClient, definition: GuardedDefinition<Input,Current>, rawKey: string, rawInput: unknown) {
  const key = IdempotencyKeySchema.parse(rawKey);
  if (!/^[A-Za-z][A-Za-z0-9]*\.v[1-9][0-9]*$/.test(definition.command)) throw new Error("INVALID_COMMAND");
  const input = definition.schema.parse(rawInput);
  if (canonicalPayload(input) !== canonicalPayload(rawInput)) throw new Error("VALIDATION: payload normalization or unknown fields rejected");
  const hash = payloadHash(definition.command,input);
  const attempt = async (recoverOnly: boolean) => db.$transaction(async (tx) => {
    // Database contract first, before discovery, authority, locks or effects.
    // A pool default or the Prisma option below cannot attest actual isolation.
    // Missing/old schema fails closed; never fall back to cooperative admission.
    await tx.$queryRawUnsafe('SELECT require_read_committed_v1()::text');
    await tx.$executeRawUnsafe("SET LOCAL lock_timeout='3s'");
    await tx.$executeRawUnsafe("SET LOCAL statement_timeout='10s'");
    const plan = await definition.discover(tx,input); // Nonlocking identity discovery.
    // Only installed fixed recipes; no cooperative fallback or arbitrary scope
    // arrays become database authority. COMPLETE derives parties from its row.
    if (plan.kind !== "OWNER" && plan.kind !== "INVENTORY" && plan.kind !== "COMPLETE" && plan.kind !== "DEAL" && plan.kind !== "COST_RECONCILE" && plan.kind !== "DISABLE_CLEANUP" && plan.kind !== "ADJUST" && plan.kind !== "CANCEL" && plan.kind !== "FINANCIAL_CORRECTION" && plan.kind !== "MESSAGE" && plan.kind !== "TRUST" && plan.kind !== "REPORT" && plan.kind !== "MODERATION") throw new Error("UNSUPPORTED_GUARD_RECIPE");
    if (plan.kind === "INVENTORY" && (definition.identity.kind !== "USER" || definition.identity.user_id !== plan.owner || plan.lot_ids.length || plan.listing_ids.length || plan.reservation_ids.length)) throw new Error("FORBIDDEN");
    if (definition.identity.kind === "WORKER" && !((plan.kind === "COMPLETE" && definition.identity.job) || (plan.kind === "DISABLE_CLEANUP" && definition.identity.service_name === "disable-cleanup.v1" && !definition.identity.job))) throw new Error("FORBIDDEN");
    if (plan.kind === "DISABLE_CLEANUP" && (definition.identity.kind !== "WORKER" || plan.reservation_ids.length !== 1)) throw new Error("INVALID_CLEANUP_TARGET");
    if (plan.kind === "OWNER" && (definition.identity.kind !== "USER" || definition.identity.user_id !== plan.owner)) throw new Error("FORBIDDEN");
    if (plan.kind === "COMPLETE" && plan.reservation_ids.length !== 1) throw new Error("INVALID_COMPLETE_TARGET");
    if (plan.kind === "DEAL" && (plan.listing_ids.length !== 1 || plan.reservation_ids.length !== 1 || !plan.new_revision_id)) throw new Error("INVALID_DEAL_TARGET");
    if (plan.kind === "COST_RECONCILE" && plan.lot_ids.length !== 1) throw new Error("INVALID_COST_TARGET");
    if (plan.kind === "ADJUST" && (definition.identity.kind !== "USER" || definition.identity.user_id !== plan.seller || plan.reservation_ids.length !== 1)) throw new Error("FORBIDDEN");
    if (plan.kind === "CANCEL" && plan.reservation_ids.length !== 1) throw new Error("INVALID_CANCEL_TARGET");
    if (plan.kind === "FINANCIAL_CORRECTION" && (definition.identity.kind !== "USER" || definition.identity.user_id !== plan.seller)) throw new Error("FORBIDDEN");
    if ((plan.kind === "MESSAGE" || plan.kind === "TRUST" || plan.kind === "REPORT" || plan.kind === "MODERATION") && definition.identity.kind !== "USER") throw new Error("FORBIDDEN");
    const id = randomUUID();
    const entered = definition.identity.kind === "WORKER" && plan.kind === "DISABLE_CLEANUP" ? await tx.$queryRawUnsafe<{principal:string}[]>(
      'SELECT enter_cleanup_v1($1,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6::uuid,$7,$8,$9::uuid) principal',
      definition.command,plan.disabled,plan.reservation_ids[0],plan.seller,plan.buyer,plan.variant,key,hash,id)
      : definition.identity.kind === "USER" && plan.kind === "COST_RECONCILE" ? await tx.$queryRawUnsafe<{principal:string}[]>(
      'SELECT enter_cost_v1($1,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6::uuid,$7,$8,$9::uuid) principal',
      definition.command,definition.identity.user_id,definition.identity.session_id,plan.lot_ids[0],plan.seller,plan.variant,key,hash,id)
      : definition.identity.kind === "USER" && plan.kind === "DEAL" ? await tx.$queryRawUnsafe<{principal:string}[]>(
      'SELECT enter_deal_v1($1,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6::uuid,$7::uuid,$8::uuid,$9::uuid,$10,$11,$12::uuid) principal',
      definition.command,definition.identity.user_id,definition.identity.session_id,plan.listing_ids[0],plan.buyer,plan.seller,plan.variant,plan.reservation_ids[0],plan.new_revision_id,key,hash,id)
      : definition.identity.kind === "WORKER" && plan.kind === "COMPLETE" ? await tx.$queryRawUnsafe<{principal:string}[]>(
      'SELECT enter_worker_v1($1,$2,$3::uuid,$4::uuid,$5::bigint,$6::uuid,$7::uuid,$8::uuid,$9::uuid,$10,$11,$12::uuid) principal',
      definition.command,definition.identity.service_name,definition.identity.job!.id,definition.identity.job!.run_id,definition.identity.job!.fence,plan.reservation_ids[0],plan.seller,plan.buyer,plan.variant,key,hash,id)
      : definition.identity.kind === "USER" && plan.kind === "INVENTORY" ? await tx.$queryRawUnsafe<{ principal: string }[]>(
      'SELECT enter_inventory_v1($1,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6,$7,$8::uuid) principal',
      definition.command,definition.identity.user_id,definition.identity.session_id,plan.owner,plan.variant,key,hash,id)
      : definition.identity.kind === "USER" && plan.kind === "OWNER" ? await tx.$queryRawUnsafe<{ principal: string }[]>(
      'SELECT enter_auth_v1($1,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6,$7,$8::uuid) principal',
      definition.command,definition.identity.user_id,definition.identity.session_id,plan.owner,plan.variant,key,hash,id)
      : definition.identity.kind === "USER" && plan.kind === "CANCEL" ? await tx.$queryRawUnsafe<{ principal: string }[]>(
      'SELECT enter_cancel_v1($1,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6::uuid,$7::uuid,$8,$9,$10::uuid) principal',
      definition.command,definition.identity.user_id,definition.identity.session_id,plan.reservation_ids[0],plan.seller,plan.buyer,plan.variant,key,hash,id)
      : definition.identity.kind === "USER" && plan.kind === "ADJUST" ? await tx.$queryRawUnsafe<{ principal: string }[]>(
      'SELECT enter_adjust_v1($1,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6::uuid,$7::uuid,$8,$9,$10::uuid) principal',
      definition.command,definition.identity.user_id,definition.identity.session_id,plan.reservation_ids[0],plan.seller,plan.buyer,plan.variant,key,hash,id)
      : definition.identity.kind === "USER" && plan.kind === "FINANCIAL_CORRECTION" ? await tx.$queryRawUnsafe<{ principal: string }[]>(
      'SELECT enter_financial_v1($1,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6::uuid,$7,$8,$9::uuid) principal',
      definition.command,definition.identity.user_id,definition.identity.session_id,plan.ledger_entry_id,plan.seller,plan.variant,key,hash,id)
      : definition.identity.kind === "USER" && plan.kind === "COMPLETE" ? await tx.$queryRawUnsafe<{ principal: string }[]>(
        'SELECT enter_complete_v1($1,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6::uuid,$7::uuid,$8,$9,$10::uuid) principal',
        definition.command,definition.identity.user_id,definition.identity.session_id,plan.reservation_ids[0],plan.seller,plan.buyer,plan.variant,key,hash,id)
      : definition.identity.kind === "USER" && plan.kind === "MESSAGE" ? await tx.$queryRawUnsafe<{ principal: string }[]>(
        'SELECT enter_message_v1($1,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6,$7,$8::uuid) principal',
        definition.command,definition.identity.user_id,definition.identity.session_id,plan.listing,plan.conversation_id,key,hash,id)
      : definition.identity.kind === "USER" && plan.kind === "TRUST" ? await tx.$queryRawUnsafe<{ principal: string }[]>(
        'SELECT enter_trust_v1($1,$2::uuid,$3::uuid,$4::uuid,$5,$6,$7::uuid) principal',
        definition.command,definition.identity.user_id,definition.identity.session_id,plan.target,key,hash,id)
      : definition.identity.kind === "USER" && plan.kind === "REPORT" ? await tx.$queryRawUnsafe<{ principal: string }[]>(
        'SELECT enter_report_v1($1,$2::uuid,$3::uuid,$4,$5,$6::uuid) principal',
        definition.command,definition.identity.user_id,definition.identity.session_id,key,hash,id)
      : definition.identity.kind === "USER" && plan.kind === "MODERATION" ? await tx.$queryRawUnsafe<{ principal: string }[]>(
        'SELECT enter_moderation_v1($1,$2::uuid,$3::uuid,$4::uuid,$5,$6,$7::uuid) principal',
        definition.command,definition.identity.user_id,definition.identity.session_id,plan.report_id,key,hash,id) : [];
    const principalId = entered[0]!.principal;
    if (definition.identity.kind === "WORKER") await definition.identity.checkCapability(tx); // Additional trusted policy, never DB fence authority.
    await definition.authorize(tx,input); // Current object authorization, even on receipt recovery.
    // Complete User and scoped delivery locks were acquired by the DB entry.
    const recovered = await findReceipt(tx,principalId,definition.command,key);
    if (recovered) {
      if (recovered.payload_hash !== hash) throw idempotencyConflict();
      await tx.$queryRawUnsafe('SELECT finish_recovery_v1($1::uuid)::text',recovered.id);
      const current = await definition.project(tx,recovered,input);
      bodyFinished = true;
      return { receipt_id: recovered.id, accepted: effect(recovered), current };
    }
    if (recoverOnly) throw new UnknownCommit();
    await tx.$queryRawUnsafe('SELECT prepare_write_v1()::text');
    // Discovery drift cannot introduce a new late user/stock/row lock.
    const reread = await definition.discover(tx,input);
    if (canonicalPayload(reread) !== canonicalPayload(plan)) throw new Error("LOCK_PLAN_CHANGED");
    await definition.validateNew(tx,input); // Recovery deliberately precedes new preview/CAS checks.
    // Closed bundle inventory from migrations 001/002/004. Admission triggers
    // are nondeferrable and the private lifecycle is scheduled by DB entry.
    // Do not inherit a caller's ALL IMMEDIATE while constructing receipt-first
    // dependencies or cyclic final-state bundles. Seal still forces ALL checks.
    await tx.$executeRawUnsafe(`SET CONSTRAINTS
      "Reservation_created_receipt_id_fkey", "CostCorrection_created_receipt_id_fkey",
      "Transfer_created_receipt_id_fkey", "FinancialCorrection_created_receipt_id_fkey",
      "StockAdjustment_created_receipt_id_fkey", reservation_original_revision_fk,
      reservation_current_revision_fk, validate_domain_final, validate_lot_cost_audit,
      validate_source_targets_final, validate_retention_final DEFERRED`);
    const accepted = AcceptedEffectSchema.parse(await definition.mutate(tx,id,input));
    await tx.$executeRawUnsafe('INSERT INTO "MutationReceipt"(id,principal_id,command,client_key,payload_hash,resource_kind,resource_id,result_version,outcome) VALUES ($1::uuid,$2::uuid,$3,$4,$5,$6,$7::uuid,$8,$9)',id,principalId,definition.command,key,hash,accepted.resource_kind,accepted.resource_id,accepted.result_version,accepted.outcome);
    const current = await definition.project(tx,accepted,input);
    // Force all deferred invariants before callback resolves; the actual COMMIT can still be unknown.
    await tx.$queryRawUnsafe('SELECT seal_write_v1($1::uuid)::text',id);
    bodyFinished = true;
    return { receipt_id: id, accepted, current };
  }, { maxWait: 5000, timeout: 15000, isolationLevel: "ReadCommitted" });
  let bodyFinished = false;
  for (let n=0; n<2; n++) {
    bodyFinished = false;
    try { return await attempt(false); }
    catch (error) {
      const code = sqlstate(error);
      if ((code === "40001" || code === "40P01") && n===0) { await delay(10 + Math.floor(Math.random()*30)); continue; }
      if (code === "23505") return attempt(true); // Fresh transaction, never read an aborted transaction.
      if (bodyFinished && !code) {
        try { return await attempt(true); }
        catch (recoveryError) {
          if (isIdempotencyConflict(recoveryError)) throw recoveryError;
          throw new UnknownCommit();
        }
      }
      throw markDefiniteRollback(error, code === "42501" ? "FORBIDDEN" : error instanceof Error ? error.message : "TRANSACTION_ROLLED_BACK");
    }
  }
  throw new Error("UNAVAILABLE");
}
function effect(receipt: Receipt): AcceptedEffect {
  return { resource_kind: receipt.resource_kind, resource_id: receipt.resource_id, result_version: receipt.result_version, outcome: receipt.outcome };
}
