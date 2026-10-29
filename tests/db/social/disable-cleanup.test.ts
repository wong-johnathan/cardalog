import { expect, test, vi } from "vitest";
import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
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

test("cleanup handover helper validates bounds without changing capability or context", async () => {
  const f = await socialFixture(true);
  try {
    await authorizeCleanup(f);
    const report = await f.buyerModeration.createReport({ target_kind: "USER", target_id: f.ids.seller, reason: "bounds", idempotency_key: "bounds-report" });
    await f.operatorModeration.act({ report_id: report.current.report_id, action: "DISABLE_USER", reason: "confirmed", idempotency_key: "bounds-disable" });
    const snapshot = async () => (await f.db.c.query(`SELECT
      (SELECT count(*)::int FROM "${f.db.schema}_jobs".subject_capability) capabilities,
      (SELECT count(*)::int FROM "${f.db.schema}_jobs".context) contexts`)).rows;
    const before = await snapshot();
    for (const value of [null, 0, 101]) {
      await expect(f.runtime.$queryRawUnsafe('SELECT finish_cleanup_handover_v1($1::int)::int completed', value)).rejects.toThrow();
      expect(await snapshot()).toEqual(before);
    }
    expect(await f.runtime.$queryRawUnsafe('SELECT finish_cleanup_handover_v1(1)::int completed')).toEqual([{ completed: 0 }]);
    expect(await f.runtime.$queryRawUnsafe('SELECT finish_cleanup_handover_v1(100)::int completed')).toEqual([{ completed: 0 }]);
    expect(await snapshot()).toEqual(before);
  } finally { await f.close(); }
});

test("more than one worker batch is resumable and retains handover authority", async () => {
  const f = await socialFixture(true);
  try {
    await authorizeCleanup(f);
    await seedPendingCopies(f, 100);
    const report = await f.buyerModeration.createReport({ target_kind: "USER", target_id: f.ids.seller, reason: "batch", idempotency_key: "batch-report" });
    await f.operatorModeration.act({ report_id: report.current.report_id, action: "DISABLE_USER", reason: "confirmed", idempotency_key: "batch-disable" });
    expect(await runDueTransfers(f.runtime)).toEqual({ scanned: 100, claimed: 0, completed: 0, already_terminal: 100, failed: 0 });
    expect((await f.db.c.query(`SELECT count(*)::int n FROM "${f.db.schema}_jobs".subject_capability WHERE login=$1`, [f.role])).rows).toEqual([{ n: 1 }]);
    expect((await f.db.c.query('SELECT count(*)::int n FROM "Reservation" WHERE seller_id=$1 AND status=\'PENDING\'', [f.ids.seller])).rows).toEqual([{ n: 1 }]);
    expect(await runDueTransfers(f.runtime)).toEqual({ scanned: 1, claimed: 0, completed: 0, already_terminal: 1, failed: 0 });
    expect((await f.db.c.query(`SELECT count(*)::int n FROM "${f.db.schema}_jobs".subject_capability WHERE login=$1`, [f.role])).rows).toEqual([{ n: 0 }]);
    expect((await f.db.c.query('SELECT count(*)::int n FROM "Reservation" WHERE seller_id=$1 AND status=\'CANCELLED\' AND cancellation_reason=\'DISABLED_PARTY\'', [f.ids.seller])).rows).toEqual([{ n: 101 }]);
  } finally { await f.close(); }
});

test("more than one hundred subjects finish in bounded batches without consuming another login", async () => {
  const f = await socialFixture(true);
  const otherRole = `cleanup_${randomUUID().replaceAll("-", "")}`;
  const password = randomBytes(24).toString("hex");
  const otherUrl = new URL(f.roleUrl); otherUrl.username = otherRole; otherUrl.password = password;
  const other = new pg.Client({ connectionString: otherUrl.toString(), options: `-c search_path=${f.db.schema}` });
  try {
    const subjects = Array.from({ length: 101 }, () => randomUUID());
    await authorizeCleanup(f);
    await f.db.c.query(`CREATE ROLE "${otherRole}" LOGIN PASSWORD '${password}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`);
    await f.db.c.query(`GRANT USAGE ON SCHEMA "${f.db.schema}" TO "${otherRole}"`);
    await f.db.c.query(`GRANT EXECUTE ON FUNCTION finish_cleanup_handover_v1(integer) TO "${otherRole}"`);
    await f.db.c.query(`INSERT INTO "${f.db.schema}_guard".command VALUES ($1,'DueDisabledCleanup.v1','DISABLE_CLEANUP',1)`, [otherRole]);
    await f.db.c.query('ALTER TABLE "User" DISABLE TRIGGER guard_admit');
    await f.db.c.query('INSERT INTO "User"(id,disabled_at) SELECT id,clock_timestamp() FROM unnest($1::uuid[]) id', [subjects]);
    await f.db.c.query('ALTER TABLE "User" ENABLE TRIGGER guard_admit');
    await f.db.c.query(`INSERT INTO "${f.db.schema}_jobs".subject_capability(login,subject_id) SELECT $1,id FROM unnest($2::uuid[]) id`, [f.role, subjects]);
    await f.db.c.query(`INSERT INTO "${f.db.schema}_jobs".subject_capability(login,subject_id) VALUES ($1,$2)`, [otherRole, subjects[0]]);
    await other.connect();
    expect(await f.runtime.$queryRawUnsafe('SELECT finish_cleanup_handover_v1(100)::int completed')).toEqual([{ completed: 100 }]);
    expect((await f.db.c.query(`SELECT login,count(*)::int n FROM "${f.db.schema}_jobs".subject_capability GROUP BY login ORDER BY login`)).rows).toEqual([
      { login: otherRole, n: 1 }, { login: f.role, n: 1 },
    ].sort((a, b) => a.login.localeCompare(b.login)));
    expect(await f.runtime.$queryRawUnsafe('SELECT finish_cleanup_handover_v1(100)::int completed')).toEqual([{ completed: 1 }]);
    expect((await f.db.c.query(`SELECT login,count(*)::int n FROM "${f.db.schema}_jobs".subject_capability GROUP BY login`)).rows).toEqual([{ login: otherRole, n: 1 }]);
    expect((await other.query(`SELECT "${f.db.schema}".finish_cleanup_handover_v1(100)::int completed`)).rows).toEqual([{ completed: 1 }]);
    expect((await f.db.c.query(`SELECT count(*)::int n FROM "${f.db.schema}_jobs".subject_capability`)).rows).toEqual([{ n: 0 }]);
  } finally {
    await other.end().catch(() => undefined);
    await f.db.c.query('ALTER TABLE "User" ENABLE TRIGGER guard_admit').catch(() => undefined);
    await f.db.c.query(`DROP OWNED BY "${otherRole}"; DROP ROLE IF EXISTS "${otherRole}"`).catch(() => undefined);
    await f.close();
  }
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

async function seedPendingCopies(f: Awaited<ReturnType<typeof socialFixture>>, count: number) {
  const rows = Array.from({ length: count }, (_, index) => ({
    reservation: randomUUID(), revision: randomUUID(), allocation: randomUUID(), receipt: randomUUID(), key: `batch-${index}`,
  }));
  const principal = (await f.db.c.query('SELECT principal_id FROM "MutationReceipt" WHERE id=$1', [f.ids.receipt])).rows[0].principal_id;
  const fixtureTables = ["MutationReceipt", "Reservation", "ReservationRevision", "ReservationAllocation", "Lot"];
  for (const table of fixtureTables) await f.db.c.query(`ALTER TABLE "${table}" DISABLE TRIGGER USER`);
  await f.db.c.query('BEGIN');
  try {
    await f.db.c.query('UPDATE "Lot" SET quantity=$1 WHERE id=$2', [count + 5, f.ids.lot]);
    for (const row of rows) {
      await f.db.c.query('INSERT INTO "MutationReceipt"(id,principal_id,command,client_key,payload_hash,resource_kind,resource_id,result_version,outcome) VALUES ($1,$2,\'Reserve.v1\',$3,$4,\'Reservation\',$5,0,\'ACCEPTED\')', [row.receipt, principal, row.key, "a".repeat(64), row.reservation]);
      await f.db.c.query('INSERT INTO "Reservation"(id,listing_id,buyer_id,seller_id,variant_id,condition,quantity,agreed_unit_price_cents,status,sold_at,due_at,original_revision_id,current_revision_id,created_receipt_id) VALUES ($1,$2,$3,$4,$5,\'NM\',1,150,\'PENDING\',now(),now()+interval \'720 hours\',$6,$6,$7)', [row.reservation, f.ids.listing, f.ids.buyer, f.ids.seller, f.ids.variant, row.revision, row.receipt]);
      await f.db.c.query('INSERT INTO "ReservationRevision"(id,reservation_id,revision_no,quantity,agreed_unit_price_cents,effective_cost_total_cents,recorded_quantity,defaulted_quantity,actor_id,cause) VALUES ($1,$2,1,1,150,100,1,0,$3,\'RESERVE\')', [row.revision, row.reservation, f.ids.seller]);
      await f.db.c.query('INSERT INTO "ReservationAllocation" SELECT $1,$2,$3,id,user_id,variant_id,condition,1,1,unit_cost_cents,cost_provenance,coalesce(unit_cost_cents,0),unit_cost_cents IS NULL,cost_version,version FROM "Lot" WHERE id=$4', [row.allocation, row.reservation, row.revision, f.ids.lot]);
    }
    await f.db.c.query('COMMIT');
  } catch (error) {
    await f.db.c.query('ROLLBACK');
    throw error;
  } finally {
    for (const table of fixtureTables) await f.db.c.query(`ALTER TABLE "${table}" ENABLE TRIGGER USER`);
  }
}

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
