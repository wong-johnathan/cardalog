import { expect, test, vi } from "vitest";
import { randomBytes } from "node:crypto";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../../../src/server/generated/prisma/client";
import { DealsService } from "../../../src/server/deals/service";
import { ModerationService } from "../../../src/server/moderation/service";
import { socialFixture } from "./fixture";
import { runDueTransfers } from "../../../src/server/deals/worker";
import type { Tx } from "../../../src/server/transactions/locks";

vi.mock("server-only", () => ({}));

async function authorizeCleanup(f: Awaited<ReturnType<typeof socialFixture>>) {
  await f.db.c.query(`INSERT INTO "${f.db.schema}_guard".command VALUES ($1,'DueDisabledCleanup.v1','DISABLE_CLEANUP',1),($1,'DealConfirm.v1','COMPLETE',1)`, [f.role]);
  await f.db.c.query(`GRANT SELECT ON "StockVersion","ReservationRevision","ReservationAllocation","Lot","Transfer","SaleAllocation","LedgerEntry","Outbox" TO "${f.role}"`);
  await f.db.c.query(`GRANT UPDATE ON "StockVersion","Reservation","Lot" TO "${f.role}"`);
  await f.db.c.query(`GRANT INSERT ON "Outbox","Transfer","SaleAllocation","LedgerEntry","Lot" TO "${f.role}"`);
}

test.each(["seller", "buyer"] as const)("report-disable hands future-due %s reservations to B4", async party => {
  const f = await socialFixture(true);
  try {
    await authorizeCleanup(f);
    expect((await f.db.c.query('SELECT due_at>clock_timestamp() future FROM "Reservation" WHERE id=$1', [f.ids.reservation])).rows).toEqual([{ future: true }]);
    const before = (await f.db.c.query('SELECT * FROM "ReservationAllocation"')).rows;
    const stockBefore = (await f.db.c.query('SELECT user_id,version FROM "StockVersion" ORDER BY user_id')).rows;
    const report = await f.buyerModeration.createReport({ target_kind: "USER", target_id: f.ids[party], reason: "abuse", idempotency_key: "report-disable" });
    await f.operatorModeration.act({ report_id: report.current.report_id, action: "DISABLE_USER", reason: "confirmed", idempotency_key: "disable" });
    expect((await f.db.c.query(`SELECT login,subject_id FROM "${f.db.schema}_jobs".subject_capability`)).rows).toEqual([{ login: f.role, subject_id: f.ids[party] }]);
    expect(await runDueTransfers(f.runtime)).toEqual({ scanned: 1, claimed: 0, completed: 0, already_terminal: 1, failed: 0 });
    expect((await f.db.c.query('SELECT status,cancellation_reason FROM "Reservation" WHERE id=$1', [f.ids.reservation])).rows).toEqual([{ status: "CANCELLED", cancellation_reason: "DISABLED_PARTY" }]);
    expect((await f.db.c.query('SELECT * FROM "ReservationAllocation"')).rows).toEqual(before);
    expect((await f.db.c.query('SELECT quantity FROM "Lot" WHERE id=$1', [f.ids.lot])).rows).toEqual([{ quantity: 5 }]);
    expect((await f.db.c.query('SELECT count(*)::int n FROM "Transfer"')).rows).toEqual([{ n: 0 }]);
    expect((await f.db.c.query('SELECT user_id,version FROM "StockVersion" ORDER BY user_id')).rows).toEqual(stockBefore.map(row => ({ ...row, version: row.user_id === f.ids.seller ? row.version + 1 : row.version })));
    expect((await f.db.c.query(`SELECT * FROM "${f.db.schema}_jobs".subject_capability`)).rows).toEqual([]);
    expect(await runDueTransfers(f.runtime)).toEqual({ scanned: 0, claimed: 0, completed: 0, already_terminal: 0, failed: 0 });
  } finally { await f.close(); }
});

test("disable, session revocation, and cleanup authority roll back atomically", async () => {
  const f = await socialFixture(true);
  try {
    await authorizeCleanup(f);
    const report = await f.buyerModeration.createReport({ target_kind: "USER", target_id: f.ids.seller, reason: "abuse", idempotency_key: "atomic-report" });
    const injected = interruptAfter(f.runtime, 'UPDATE "Session" SET revoked_at');
    const moderation = new ModerationService(injected.client, { user_id: f.operator, session_id: f.operatorSession, operator: true });
    await expect(moderation.act({ report_id: report.current.report_id, action: "DISABLE_USER", reason: "confirmed", idempotency_key: "atomic-disable" })).rejects.toThrow("INJECTED_BOUNDARY");
    expect(injected.reached()).toBe(true);
    expect((await f.db.c.query('SELECT disabled_at FROM "User" WHERE id=$1', [f.ids.seller])).rows).toEqual([{ disabled_at: null }]);
    expect((await f.db.c.query('SELECT status FROM "Report" WHERE id=$1', [report.current.report_id])).rows).toEqual([{ status: "OPEN" }]);
    expect((await f.db.c.query(`SELECT count(*)::int n FROM "${f.db.schema}_jobs".subject_capability`)).rows).toEqual([{ n: 0 }]);
    expect((await f.db.c.query('SELECT count(*)::int n FROM "ModerationAction" WHERE report_id=$1', [report.current.report_id])).rows).toEqual([{ n: 0 }]);
  } finally { await f.close(); }
});

test("completed evidence is byte-preserved while an empty disable handover completes", async () => {
  const f = await socialFixture();
  try {
    await authorizeCleanup(f);
    const before = (await f.db.c.query('SELECT pg_catalog.to_jsonb(r) row FROM "Reservation" r WHERE id=$1', [f.ids.reservation])).rows[0].row;
    const report = await f.buyerModeration.createReport({ target_kind: "USER", target_id: f.ids.seller, reason: "abuse", idempotency_key: "completed-report" });
    await f.operatorModeration.act({ report_id: report.current.report_id, action: "DISABLE_USER", reason: "confirmed", idempotency_key: "completed-disable" });
    expect((await f.db.c.query(`SELECT subject_id FROM "${f.db.schema}_jobs".subject_capability`)).rows).toEqual([{ subject_id: f.ids.seller }]);
    expect(await runDueTransfers(f.runtime)).toEqual({ scanned: 0, claimed: 0, completed: 0, already_terminal: 0, failed: 0 });
    expect((await f.db.c.query('SELECT pg_catalog.to_jsonb(r) row FROM "Reservation" r WHERE id=$1', [f.ids.reservation])).rows[0].row).toEqual(before);
    expect((await f.db.c.query(`SELECT count(*)::int n FROM "${f.db.schema}_jobs".subject_capability`)).rows).toEqual([{ n: 0 }]);
  } finally { await f.close(); }
});

test("restricted runtime cannot mint cleanup authority and partial cleanup remains resumable", async () => {
  const f = await socialFixture(true);
  try {
    expect(await f.runtime.$queryRawUnsafe('SELECT finish_cleanup_handover_v1(1)::int completed')).toEqual([{ completed: 0 }]);
    await expect(f.runtime.$executeRawUnsafe(`INSERT INTO "${f.db.schema}_jobs".subject_capability VALUES (current_user,$1::uuid)`, f.ids.seller)).rejects.toThrow();
    await authorizeCleanup(f);
    const report = await f.buyerModeration.createReport({ target_kind: "USER", target_id: f.ids.seller, reason: "abuse", idempotency_key: "partial-report" });
    await f.operatorModeration.act({ report_id: report.current.report_id, action: "DISABLE_USER", reason: "confirmed", idempotency_key: "partial-disable" });
    const injected = interruptAfter(f.runtime, 'SET status=\'CANCELLED\'');
    expect(await runDueTransfers(injected.client)).toEqual({ scanned: 1, claimed: 0, completed: 0, already_terminal: 0, failed: 1 });
    expect(injected.reached()).toBe(true);
    expect((await f.db.c.query('SELECT status FROM "Reservation" WHERE id=$1', [f.ids.reservation])).rows).toEqual([{ status: "PENDING" }]);
    expect((await f.db.c.query(`SELECT subject_id FROM "${f.db.schema}_jobs".subject_capability`)).rows).toEqual([{ subject_id: f.ids.seller }]);
    expect(await runDueTransfers(f.runtime)).toEqual({ scanned: 1, claimed: 0, completed: 0, already_terminal: 1, failed: 0 });
    expect(await runDueTransfers(f.runtime)).toEqual({ scanned: 0, claimed: 0, completed: 0, already_terminal: 0, failed: 0 });
  } finally { await f.close(); }
});

test.each([true, false])("controlled disable/confirm race commits one terminal truth disableFirst=%s", async disableFirst => {
  const f = await socialFixture(true);
  const winnerDb = new PrismaClient({ adapter: new PrismaPg(f.settings, { schema: f.db.schema }) });
  const loserDb = new PrismaClient({ adapter: new PrismaPg(f.settings, { schema: f.db.schema }) });
  const winner = heldTransaction(winnerDb, disableFirst ? 'UPDATE "User" SET disabled_at' : "SET status='PROCESSING'"), loser = heldTransaction(loserDb);
  let first: Promise<unknown> | undefined, second: Promise<unknown> | undefined;
  try {
    await authorizeCleanup(f);
    const report = await f.buyerModeration.createReport({ target_kind: "USER", target_id: f.ids.seller, reason: "abuse", idempotency_key: `race-report-${disableFirst}` });
    const key = randomBytes(32);
    const act = (db: PrismaClient) => new ModerationService(db, { user_id: f.operator, session_id: f.operatorSession, operator: true });
    const confirm = (db: PrismaClient) => new DealsService(db, { user_id: f.ids.buyer, session_id: f.buyerSession }, key)
      .confirm({ reservation_id: f.ids.reservation, expected_version: 0, confirmed_quantity: 2, confirmed_unit_price_cents: "150", idempotency_key: `race-confirm-${disableFirst}` });
    const disable = (db: PrismaClient) => act(db).act({ report_id: report.current.report_id, action: "DISABLE_USER", reason: "confirmed", idempotency_key: `race-disable-${disableFirst}` });
    first = disableFirst ? disable(winner.client) : confirm(winner.client);
    const firstResult = first!.then(value => ({ ok: true, value }), value => ({ ok: false, value }));
    const winnerSignal = await Promise.race([winner.entered.then(pid => ({ pid })), firstResult.then(result => ({ result }))]);
    if ("result" in winnerSignal) throw new Error(`WINNER_SETTLED_BEFORE_LATCH:${String(winnerSignal.result.value)}`);
    const winningPid = winnerSignal.pid;
    second = disableFirst ? confirm(loser.client) : disable(loser.client);
    const secondResult = second!.then(value => ({ ok: true, value }), value => ({ ok: false, value }));
    const losingPid = await loser.entered;
    let blocked = false;
    const until = Date.now() + 1500;
    while (Date.now() < until) {
      blocked = (await f.db.c.query('SELECT $1::int=ANY(pg_blocking_pids($2::int)) blocked', [winningPid, losingPid])).rows[0].blocked;
      if (blocked) break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    expect(blocked).toBe(true);
    winner.release();
    expect((await firstResult).ok).toBe(true);
    const later = await secondResult;
    expect(later.ok).toBe(!disableFirst);
    expect(await runDueTransfers(f.runtime)).toMatchObject({ failed: 0 });
    const state = (await f.db.c.query('SELECT status,cancellation_reason FROM "Reservation" WHERE id=$1', [f.ids.reservation])).rows[0];
    expect(state).toEqual(disableFirst ? { status: "CANCELLED", cancellation_reason: "DISABLED_PARTY" } : { status: "COMPLETED", cancellation_reason: null });
    expect((await f.db.c.query('SELECT count(*)::int n FROM "Transfer"')).rows[0].n).toBe(disableFirst ? 0 : 1);
    expect((await f.db.c.query(`SELECT count(*)::int n FROM "${f.db.schema}_jobs".subject_capability`)).rows[0].n).toBe(0);
  } finally { winner.release(); await Promise.allSettled([first, second]); await Promise.all([winnerDb.$disconnect(), loserDb.$disconnect()]); await f.close(); }
});

function interruptAfter(db: PrismaClient, needle: string) {
  let reached = false;
  const client = new Proxy(db, { get(target, property) {
    if (property !== "$transaction") { const member = Reflect.get(target, property); return typeof member === "function" ? member.bind(target) : member; }
    return (callback: (tx: Tx) => Promise<unknown>, options: object) => target.$transaction(tx => callback(new Proxy(tx, { get(t, p) {
      const member = Reflect.get(t, p);
      if ((p === "$executeRawUnsafe" || p === "$queryRawUnsafe") && typeof member === "function") return async (...args: unknown[]) => {
        const result = await member.apply(t, args);
        if (!reached && String(args[0]).includes(needle)) { reached = true; throw new Error("INJECTED_BOUNDARY"); }
        return result;
      };
      return typeof member === "function" ? member.bind(t) : member;
    } })), options);
  } });
  return { client, reached: () => reached };
}

function heldTransaction(db: PrismaClient, holdAfter?: string) {
  let release!: () => void, ready!: (pid: number) => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const entered = new Promise<number>(resolve => { ready = resolve; });
  const client = new Proxy(db, { get(target, property) {
    if (property !== "$transaction") { const member = Reflect.get(target, property); return typeof member === "function" ? member.bind(target) : member; }
    return (callback: (tx: Tx) => Promise<unknown>, options: object) => target.$transaction(async tx => {
      const [backend] = await tx.$queryRawUnsafe<{ pid: number }[]>('SELECT pg_backend_pid() pid');
      if (!holdAfter) ready(backend!.pid);
      return callback(new Proxy(tx, { get(t, p) {
        const member = Reflect.get(t, p);
        if ((p === "$queryRawUnsafe" || p === "$executeRawUnsafe") && typeof member === "function") return async (...args: unknown[]) => {
          const result = await member.apply(t, args);
          if (holdAfter && String(args[0]).includes(holdAfter)) { ready(backend!.pid); await gate; }
          return result;
        };
        return typeof member === "function" ? member.bind(t) : member;
      } }));
    }, options);
  } });
  return { client, entered, release };
}
