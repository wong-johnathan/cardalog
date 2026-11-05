import { expect, test, vi } from "vitest";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../../../src/server/generated/prisma/client";
import { MessagesService } from "../../../src/server/messages/service";
import type { Tx } from "../../../src/server/transactions/locks";
import { socialFixture } from "./fixture";

vi.mock("server-only", () => ({}));

test.each([true, false])("watermark uses database microseconds and UUID tie-break, tied=%s", async tied => {
  const f = await socialFixture();
  try {
    const c = (await f.buyerMessages.enquire({ listing_id: f.ids.listing, idempotency_key: "precision-thread" })).current.conversation_id;
    const ids: string[] = [];
    for (const key of ["precision-one", "precision-two"]) ids.push((await f.sellerMessages.send({ conversation_id: c, body: key, idempotency_key: key })).accepted.resource_id);
    ids.sort();
    const older = tied ? ids[0]! : ids[1]!, newer = tied ? ids[1]! : ids[0]!;
    // Controlled fixture timestamps differ below JS Date precision. For equal
    // timestamps, UUID order is the same stable tie-break used by thread GET.
    await f.db.c.query('BEGIN');
    await f.db.c.query('ALTER TABLE "Message" DISABLE TRIGGER guard_admit');
    await f.db.c.query('UPDATE "Message" SET created_at=$1::timestamptz WHERE id=$2', ["2026-10-28T00:00:00.000001Z", older]);
    await f.db.c.query('UPDATE "Message" SET created_at=$1::timestamptz WHERE id=$2', [tied ? "2026-10-28T00:00:00.000001Z" : "2026-10-28T00:00:00.000002Z", newer]);
    await f.db.c.query('ALTER TABLE "Message" ENABLE TRIGGER guard_admit');
    await f.db.c.query('COMMIT');
    // The initial watermark is later than controlled timestamps; remove only
    // that fixture marker before exercising the real guarded ACK path.
    await f.db.c.query('BEGIN');
    await f.db.c.query('ALTER TABLE "ReadWatermark" DISABLE TRIGGER guard_admit');
    await f.db.c.query('DELETE FROM "ReadWatermark" WHERE user_id=$1 AND conversation_id=$2', [f.ids.buyer, c]);
    await f.db.c.query('ALTER TABLE "ReadWatermark" ENABLE TRIGGER guard_admit');
    await f.db.c.query('COMMIT');
    await f.buyerMessages.read({ conversation_id: c, last_read_message_id: older, idempotency_key: "precision-old" });
    expect((await f.buyerMessages.readThread(c)).unread_count).toBe(1);
    await f.buyerMessages.read({ conversation_id: c, last_read_message_id: newer, idempotency_key: "precision-new" });
    await f.buyerMessages.read({ conversation_id: c, last_read_message_id: older, idempotency_key: "precision-delayed" });
    expect((await f.db.c.query('SELECT last_read_message_id FROM "ReadWatermark" WHERE user_id=$1 AND conversation_id=$2', [f.ids.buyer, c])).rows).toEqual([{ last_read_message_id: newer }]);
    expect((await f.buyerMessages.readThread(c)).unread_count).toBe(0);
    expect((await f.buyerMessages.listThreads())[0]!.unread_count).toBe(0);
  } finally { await f.close(); }
});

// Latches surround real queries on a single checked-out transaction client.
// They neither replace SQL results nor bypass database admission/session locks.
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

for (const scenario of ["text-send", "system-send", "ordered-acks"] as const) {
  test.each([true, false])(`two checked-out connections serialize ${scenario}, ackFirst=%s`, async ackFirst => {
    const f = await socialFixture();
    const winnerDb = new PrismaClient({ adapter: new PrismaPg(f.settings, { schema: f.db.schema }) });
    const loserDb = new PrismaClient({ adapter: new PrismaPg(f.settings, { schema: f.db.schema }) });
    const winner = heldTransaction(winnerDb, 'INSERT INTO "ReadWatermark"'), loser = heldTransaction(loserDb);
    let first: Promise<unknown> | undefined, second: Promise<unknown> | undefined;
    try {
      const initial = (await f.buyerMessages.enquire({ listing_id: f.ids.listing, idempotency_key: "race-thread" })).current;
      const c = initial.conversation_id;
      const system = scenario === "system-send";
      const reader = system ? f.ids.seller : f.ids.buyer;
      const session = system ? f.sellerSession : f.buyerSession;
      const sender = system ? f.ids.buyer : f.ids.seller;
      const senderSession = system ? f.buyerSession : f.sellerSession;
      const send = (db: PrismaClient, key: string) => new MessagesService(db, { user_id: sender, session_id: senderSession }).send({ conversation_id: c, body: key, idempotency_key: key });
      const m1 = system ? initial.messages[0]!.message_id : (await send(f.runtime, "first-message")).accepted.resource_id;
      const m2 = scenario === "ordered-acks" ? (await send(f.runtime, "second-message")).accepted.resource_id : undefined;
      const ack = (db: PrismaClient, id: string, key: string) => new MessagesService(db, { user_id: reader, session_id: session }).read({ conversation_id: c, last_read_message_id: id, idempotency_key: key });
      // For send-first, hold immediately after the guarded message INSERT instead.
      const sendingWinner = !ackFirst && scenario !== "ordered-acks" ? heldTransaction(winnerDb, 'INSERT INTO "Message"') : winner;
      const activeWinner = sendingWinner;
      try {
        first = ackFirst ? ack(activeWinner.client, m1, "first-ack") : m2 ? ack(activeWinner.client, m2, "new-ack") : send(activeWinner.client, "later-message");
        const firstResult = first.then(value => ({ ok: true, value }), value => ({ ok: false, value }));
        const signal = await Promise.race([activeWinner.entered.then(pid => ({ pid })), firstResult.then(result => ({ result }))]);
        if ("result" in signal) throw new Error(`WINNER_SETTLED_BEFORE_LATCH:${String(signal.result.value)}`);
        second = ackFirst ? m2 ? ack(loser.client, m2, "new-ack") : send(loser.client, "later-message") : ack(loser.client, m1, "old-ack");
        const secondResult = second.then(value => ({ ok: true, value }), value => ({ ok: false, value }));
        const losingPid = await loser.entered;
        expect(losingPid).not.toBe(signal.pid);
        let blocked = false;
        const until = Date.now() + 1500;
        while (Date.now() < until) {
          blocked = (await f.db.c.query('SELECT $1::int=ANY(pg_blocking_pids($2::int)) blocked', [signal.pid, losingPid])).rows[0].blocked;
          if (blocked) break;
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        expect(blocked).toBe(true);
        activeWinner.release();
        expect((await firstResult).ok).toBe(true);
        expect((await secondResult).ok).toBe(true);
        const service = new MessagesService(f.runtime, { user_id: reader, session_id: session });
        const expectedMarker = m2 ?? m1;
        expect((await f.db.c.query('SELECT last_read_message_id FROM "ReadWatermark" WHERE user_id=$1 AND conversation_id=$2', [reader, c])).rows).toEqual([{ last_read_message_id: expectedMarker }]);
        const unread = scenario === "ordered-acks" ? 0 : 1;
        expect((await service.readThread(c)).unread_count).toBe(unread);
        expect((await service.listThreads())[0]!.unread_count).toBe(unread);
        // Reordered same-key recovery and a new-key duplicate cannot consume the later send.
        await ack(f.runtime, m1, ackFirst ? "first-ack" : "old-ack");
        await ack(f.runtime, m1, "duplicate-ack");
        expect((await service.readThread(c)).unread_count).toBe(unread);
        expect((await f.db.c.query('SELECT last_read_message_id FROM "ReadWatermark" WHERE user_id=$1 AND conversation_id=$2', [reader, c])).rows).toEqual([{ last_read_message_id: expectedMarker }]);
      } finally { activeWinner.release(); await Promise.allSettled([first, second]); }
    } finally {
      winner.release();
      await Promise.allSettled([first, second]);
      await Promise.all([winnerDb.$disconnect(), loserDb.$disconnect()]);
      await f.close();
    }
  });
}
