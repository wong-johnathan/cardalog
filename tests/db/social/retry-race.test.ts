import { expect, test, vi } from "vitest";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../../../src/server/generated/prisma/client";
import type { Tx } from "../../../src/server/transactions/locks";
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
  } finally {
    winner.release();
    await Promise.allSettled([first, second]);
    await Promise.all([db1.$disconnect(), db2.$disconnect()]);
    await f.close();
  }
});
