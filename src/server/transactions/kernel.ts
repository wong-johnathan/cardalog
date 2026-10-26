import "server-only";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { z } from "zod";
import type { PrismaClient } from "../generated/prisma/client";
import { canonicalPayload, IdempotencyKeySchema } from "../../contracts/common";
import { AcceptedEffectSchema, type AcceptedEffect } from "../../contracts/domain/mutations";
import { lockUsers, lockStockAndRows, lockScopes, type LockPlan, type Tx } from "./locks";

export type { AcceptedEffect } from "../../contracts/domain/mutations";
export type Identity = Readonly<{ kind: "USER"; user_id: string; session_id: string }> |
  Readonly<{ kind: "WORKER"; service_name: "auto-transfer.v1" | "disable-cleanup.v1" | "ingestion.v1" | "deletion.v1"; checkCapability: (tx: Tx) => Promise<void> }>;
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
export function payloadHash(command: string, validated: unknown) {
  return createHash("sha256").update(canonicalPayload({ encoding: "cardalog.typed-json.v1", command, payload: validated })).digest("hex");
}
async function principal(tx: Tx, identity: Identity) {
  if (identity.kind === "USER") {
    const sessions = await tx.$queryRawUnsafe<{ id: string }[]>(
      'SELECT s.id FROM "Session" s JOIN "User" u ON u.id=s.user_id WHERE s.id=$1::uuid AND s.user_id=$2::uuid AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp() AND u.disabled_at IS NULL', identity.session_id,identity.user_id);
    if (sessions.length !== 1) throw new Error("FORBIDDEN");
    await tx.$executeRawUnsafe('INSERT INTO "MutationPrincipal"(id,kind,user_id) VALUES ($1::uuid,\'USER\',$2::uuid) ON CONFLICT(user_id) DO NOTHING',randomUUID(),identity.user_id);
    const rows = await tx.$queryRawUnsafe<{ id: string }[]>('SELECT id FROM "MutationPrincipal" WHERE kind=\'USER\' AND user_id=$1::uuid',identity.user_id);
    return rows[0]!.id;
  }
  await identity.checkCapability(tx); // Lease/fence checked independently on every request/recovery.
  await tx.$executeRawUnsafe('INSERT INTO "MutationPrincipal"(id,kind,service_name) VALUES ($1::uuid,\'WORKER\',$2) ON CONFLICT(service_name) DO NOTHING',randomUUID(),identity.service_name);
  const rows = await tx.$queryRawUnsafe<{ id: string }[]>('SELECT id FROM "MutationPrincipal" WHERE kind=\'WORKER\' AND service_name=$1',identity.service_name);
  return rows[0]!.id;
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
    if (definition.identity.kind === "USER" && !lockScopes(plan).users.includes(definition.identity.user_id)) throw new Error("FORBIDDEN");
    await lockUsers(tx,plan);
    if (definition.identity.kind === "USER" && plan.kind === "DISABLE_CLEANUP") throw new Error("FORBIDDEN");
    const principalId = await principal(tx,definition.identity);
    await definition.authorize(tx,input); // Current object authorization, even on receipt recovery.
    // Complete User set is held before the scoped delivery lock. No global raw-key lookup.
    await tx.$queryRawUnsafe('SELECT pg_advisory_xact_lock(hashtextextended($1,1))::text', `${principalId}:${definition.command}:${key}`);
    const recovered = await findReceipt(tx,principalId,definition.command,key);
    if (recovered) {
      if (recovered.payload_hash !== hash) throw new Error("IDEMPOTENCY_CONFLICT");
      const current = await definition.project(tx,recovered,input);
      bodyFinished = true;
      return { receipt_id: recovered.id, accepted: effect(recovered), current };
    }
    if (recoverOnly) throw new UnknownCommit();
    await lockStockAndRows(tx,plan);
    // Discovery drift cannot introduce a new late user/stock/row lock.
    const reread = await definition.discover(tx,input);
    if (canonicalPayload(reread) !== canonicalPayload(plan)) throw new Error("LOCK_PLAN_CHANGED");
    await definition.validateNew(tx,input); // Recovery deliberately precedes new preview/CAS checks.
    const id = randomUUID();
    const accepted = AcceptedEffectSchema.parse(await definition.mutate(tx,id,input));
    await tx.$executeRawUnsafe('INSERT INTO "MutationReceipt"(id,principal_id,command,client_key,payload_hash,resource_kind,resource_id,result_version,outcome) VALUES ($1::uuid,$2::uuid,$3,$4,$5,$6,$7::uuid,$8,$9)',id,principalId,definition.command,key,hash,accepted.resource_kind,accepted.resource_id,accepted.result_version,accepted.outcome);
    const current = await definition.project(tx,accepted,input);
    // Force all deferred invariants before callback resolves; the actual COMMIT can still be unknown.
    await tx.$executeRawUnsafe("SET CONSTRAINTS ALL IMMEDIATE");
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
          if (recoveryError instanceof Error && ["FORBIDDEN","IDEMPOTENCY_CONFLICT"].includes(recoveryError.message)) throw recoveryError;
          throw new UnknownCommit();
        }
      }
      throw error;
    }
  }
  throw new Error("UNAVAILABLE");
}
function effect(receipt: Receipt): AcceptedEffect {
  return { resource_kind: receipt.resource_kind, resource_id: receipt.resource_id, result_version: receipt.result_version, outcome: receipt.outcome };
}
