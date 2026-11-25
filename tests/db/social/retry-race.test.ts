import { expect, test, vi } from "vitest";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../../../src/server/generated/prisma/client";
import type { Tx } from "../../../src/server/transactions/locks";
import { ListingsService } from "../../../src/server/listings/service";
import { MessagesService } from "../../../src/server/messages/service";
import { ModerationService } from "../../../src/server/moderation/service";
import { socialFixture } from "./fixture";
vi.mock("server-only", () => ({}));

function connection(db: PrismaClient, hold: boolean) {
  let release!: () => void, ready!: (pid: number) => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const entered = new Promise<number>(resolve => { ready = resolve; });
  const client = new Proxy(db, { get(target, property) {
    const member = Reflect.get(target, property);
    if (property !== "$transaction") return typeof member === "function" ? member.bind(target) : member;
    return (callback: (tx: Tx) => Promise<unknown>, options: object) => target.$transaction(async tx => {
      const [row] = await tx.$queryRawUnsafe<{ pid: number }[]>('SELECT pg_backend_pid() pid');
      if (!hold) ready(row!.pid);
      return callback(new Proxy(tx, { get(t, p) {
        const method = Reflect.get(t, p);
        if (p === "$queryRawUnsafe") return async (...args: unknown[]) => {
          const result = await method.apply(t, args);
          if (hold && String(args[0]).includes('SELECT seal_write_v1')) { ready(row!.pid); await gate; }
          return result;
        };
        return typeof method === "function" ? method.bind(t) : method;
      } }));
    }, options);
  } });
  return { client, entered, release };
}

test.each(["enquiry-new-key", "enquiry-same-key", "send", "moderation"] as const)("T03/T05 forced two-connection %s recovers committed winner", async kind => {
  const f = await socialFixture();
  const db1 = new PrismaClient({ adapter: new PrismaPg(f.settings, { schema: f.db.schema }) });
  const db2 = new PrismaClient({ adapter: new PrismaPg(f.settings, { schema: f.db.schema }) });
  const winner = connection(db1, true), loser = connection(db2, false);
  let first: Promise<unknown> | undefined, second: Promise<unknown> | undefined;
  try {
    const c = kind === "send" ? (await f.buyerMessages.enquire({ listing_id: f.ids.listing, idempotency_key: "thread" })).current.conversation_id : undefined;
    if (kind === "moderation") {
      await f.db.c.query('ALTER TABLE "Listing" DISABLE TRIGGER guard_admit');
      await f.db.c.query('UPDATE "Listing" SET quantity=3 WHERE id=$1', [f.ids.listing]);
      await f.db.c.query('ALTER TABLE "Listing" ENABLE TRIGGER guard_admit');
    }
    const report = kind === "moderation" ? (await f.buyerModeration.createReport({ target_kind: "LISTING", target_id: f.ids.listing, reason: "report", idempotency_key: "report" })).current.report_id : undefined;
    const invoke = (db: PrismaClient, key: string) => {
      if (kind === "moderation") return new ModerationService(db, { user_id: f.operator, session_id: f.operatorSession, operator: true }).act({ report_id: report!, action: "HIDE_LISTING", reason: "hide", idempotency_key: key });
      const messages = new MessagesService(db, { user_id: f.ids.buyer, session_id: f.buyerSession });
      return kind === "send" ? messages.send({ conversation_id: c!, body: "once", idempotency_key: key }) : messages.enquire({ listing_id: f.ids.listing, idempotency_key: key });
    };
    first = invoke(winner.client, "race-key");
    const result1 = first.then(value => ({ ok: true as const, value }), error => ({ ok: false as const, error }));
    const signal = await Promise.race([winner.entered.then(pid => ({ pid })), result1.then(result => ({ result }))]);
    if ("result" in signal) throw new Error(`WINNER_SETTLED_BEFORE_LATCH:${JSON.stringify(signal.result)}`);
    second = invoke(loser.client, kind === "enquiry-new-key" ? "different-key" : "race-key");
    const result2 = second.then(value => ({ ok: true as const, value }), error => ({ ok: false as const, error }));
    const pid2 = await loser.entered;
    expect(pid2).not.toBe(signal.pid);
    let blocked = false;
    const until = Date.now() + 1500;
    while (Date.now() < until) {
      blocked = (await f.db.c.query('SELECT $1::int=ANY(pg_blocking_pids($2::int)) blocked', [signal.pid, pid2])).rows[0].blocked;
      if (blocked) break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    expect(blocked).toBe(true);
    winner.release();
    const a = await result1, b = await result2;
    expect(a.ok).toBe(true); expect(b.ok).toBe(true);
    if (!a.ok || !b.ok) throw new Error("RACE_FAILED");
    if (kind !== "enquiry-new-key") expect(b.value).toEqual(a.value);
    else {
      const outcomes = (await f.db.c.query('SELECT resource_id FROM "MutationReceipt" WHERE command=\'MessageEnquire.v1\'')).rows;
      expect(outcomes).toHaveLength(2);
      expect(outcomes[0].resource_id).toBe(outcomes[1].resource_id);
    }
    expect((await f.db.c.query('SELECT count(*)::int n FROM "Conversation"')).rows[0].n).toBe(kind === "moderation" ? 0 : 1);
    expect((await f.db.c.query('SELECT count(*)::int n FROM "Message" WHERE kind=\'SYSTEM\'')).rows[0].n).toBe(kind === "moderation" ? 0 : 1);
    expect((await f.db.c.query('SELECT count(*)::int n FROM "Message" WHERE kind=\'TEXT\'')).rows[0].n).toBe(kind === "send" ? 1 : 0);
    expect((await f.db.c.query('SELECT count(*)::int n FROM "ModerationAction"')).rows[0].n).toBe(kind === "moderation" ? 1 : 0);
    if (kind === "moderation") {
      expect((await f.db.c.query('SELECT quantity,status,version FROM "Listing" WHERE id=$1', [f.ids.listing])).rows[0])
        .toEqual({ quantity: 0, status: "CLOSED", version: 1 });
    }
  } finally {
    winner.release();
    await Promise.allSettled([first, second]);
    await Promise.all([db1.$disconnect(), db2.$disconnect()]);
    await f.close();
  }
});

test("positive-stock moderation serializes after an in-flight guarded seller edit", async () => {
  const f = await socialFixture();
  const db1 = new PrismaClient({ adapter: new PrismaPg(f.settings, { schema: f.db.schema }) });
  const db2 = new PrismaClient({ adapter: new PrismaPg(f.settings, { schema: f.db.schema }) });
  const sellerConnection = connection(db1, true);
  const moderationConnection = connection(db2, false);
  let edit: Promise<unknown> | undefined, hide: Promise<unknown> | undefined;
  try {
    await f.db.c.query('ALTER TABLE "Listing" DISABLE TRIGGER guard_admit');
    await f.db.c.query('UPDATE "Listing" SET quantity=3 WHERE id=$1', [f.ids.listing]);
    await f.db.c.query('ALTER TABLE "Listing" ENABLE TRIGGER guard_admit');
    await f.db.c.query('ALTER TABLE "User" DISABLE TRIGGER guard_admit');
    await f.db.c.query('UPDATE "User" SET google_sub=\'r17-verified-seller\' WHERE id=$1', [f.ids.seller]);
    await f.db.c.query('ALTER TABLE "User" ENABLE TRIGGER guard_admit');
    await f.db.c.query(`INSERT INTO "${f.db.schema}_guard".command VALUES ($1,'ListingEdit.v1','LISTING',1)`, [f.role]);
    await f.db.c.query(`GRANT SELECT ON "StockVersion","Lot","ReservationAllocation","VariantPolicy","KeepOverride","Printing","Card","AuthToken" TO "${f.role}"`);
    await f.db.c.query(`GRANT UPDATE ON "StockVersion" TO "${f.role}"`);
    const report = await f.buyerModeration.createReport({ target_kind: "LISTING", target_id: f.ids.listing, reason: "race", idempotency_key: "race-report" });
    const seller = new ListingsService(sellerConnection.client, { user_id: f.ids.seller, session_id: f.session }, Buffer.alloc(32, 7));
    edit = seller.edit({
      listing_id: f.ids.listing, quantity: 3, unit_price_cents: "151", location: null, note: "edited",
      expected_version: 0, idempotency_key: "seller-edit",
    });
    const editResult = edit.then(value => ({ ok: true as const, value }), error => ({ ok: false as const, error }));
    const sellerSignal = await Promise.race([sellerConnection.entered.then(pid => ({ pid })), editResult.then(result => ({ result }))]);
    if ("result" in sellerSignal) throw sellerSignal.result.ok ? new Error("SELLER_EDIT_SETTLED_BEFORE_LATCH") : sellerSignal.result.error;
    const sellerPid = sellerSignal.pid;
    hide = new ModerationService(moderationConnection.client, { user_id: f.operator, session_id: f.operatorSession, operator: true })
      .act({ report_id: report.current.report_id, action: "HIDE_LISTING", reason: "confirmed", idempotency_key: "hide-after-edit" });
    const hideResult = hide.then(value => ({ ok: true as const, value }), error => ({ ok: false as const, error }));
    const moderationPid = await moderationConnection.entered;
    let blocked = false;
    const until = Date.now() + 1500;
    while (Date.now() < until) {
      blocked = (await f.db.c.query('SELECT $1::int=ANY(pg_blocking_pids($2::int)) blocked', [sellerPid, moderationPid])).rows[0].blocked;
      if (blocked) break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    expect(blocked).toBe(true);
    sellerConnection.release();
    expect((await editResult).ok).toBe(true);
    expect((await hideResult).ok).toBe(true);
    expect((await f.db.c.query('SELECT quantity,status,version,unit_price_cents::text,note FROM "Listing" WHERE id=$1', [f.ids.listing])).rows[0])
      .toEqual({ quantity: 0, status: "CLOSED", version: 2, unit_price_cents: "151", note: "edited" });
    expect((await f.db.c.query('SELECT version FROM "StockVersion" WHERE user_id=$1 AND variant_id=$2', [f.ids.seller, f.ids.variant])).rows[0].version).toBe(1);
    expect((await f.db.c.query('SELECT count(*)::int n FROM "ModerationAction" WHERE report_id=$1', [report.current.report_id])).rows[0].n).toBe(1);
    expect((await f.db.c.query('SELECT command,count(*)::int n FROM "MutationReceipt" WHERE command IN (\'ListingEdit.v1\',\'ModerationAct.v1\') GROUP BY command ORDER BY command')).rows)
      .toEqual([{ command: "ListingEdit.v1", n: 1 }, { command: "ModerationAct.v1", n: 1 }]);
  } finally {
    sellerConnection.release();
    await Promise.allSettled([edit, hide].filter((value): value is Promise<unknown> => value !== undefined));
    await Promise.all([db1.$disconnect(), db2.$disconnect()]);
    await f.close();
  }
});
