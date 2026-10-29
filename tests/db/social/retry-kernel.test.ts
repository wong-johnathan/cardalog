import { randomUUID } from "node:crypto";
import { expect, test, vi } from "vitest";
import type { PrismaClient } from "../../../src/server/generated/prisma/client";
import type { Tx } from "../../../src/server/transactions/locks";
import { MessagesService } from "../../../src/server/messages/service";
import { ModerationService } from "../../../src/server/moderation/service";
import { socialFixture } from "./fixture";
vi.mock("server-only", () => ({}));

// Fault transport only: all callbacks use one real checked-out restricted
// transaction client. No invented SQL results, auth mocks or guard bypasses.
function transport(db: PrismaClient, options: { lostAck?: boolean; failAfter?: string; redirect?: { from: string; to: string } }) {
  let lost = false;
  return new Proxy(db, { get(target, property) {
    const member = Reflect.get(target, property);
    if (property !== "$transaction") return typeof member === "function" ? member.bind(target) : member;
    return async (callback: (tx: Tx) => Promise<unknown>, settings: object) => {
      const value = await target.$transaction(tx => callback(new Proxy(tx, { get(t, p) {
        const method = Reflect.get(t, p);
        if ((p === "$queryRawUnsafe" || p === "$executeRawUnsafe") && typeof method === "function") return async (...args: unknown[]) => {
          const sql = String(args[0]);
          if (options.redirect && sql.startsWith('UPDATE "Listing"')) args = args.map((v, i) => i && v === options.redirect!.from ? options.redirect!.to : v);
          const result = await method.apply(t, args);
          if (options.failAfter && sql.includes(options.failAfter)) throw new Error("INJECTED_PRECOMMIT_FAILURE");
          return result;
        };
        return typeof method === "function" ? method.bind(t) : method;
      } })), settings);
      if (options.lostAck && !lost) { lost = true; throw new Error("INJECTED_LOST_COMMIT_ACK"); }
      return value;
    };
  } });
}

test.each(["enquire", "enquire-duplicate", "send", "moderate", "disable"] as const)("T03/T05 %s recovers an actual committed transaction after lost ACK", async kind => {
  const f = await socialFixture();
  try {
    const db = transport(f.runtime, { lostAck: true });
    let recovered: { receipt_id: string; accepted: { resource_id: string }; current: unknown };
    if (kind === "moderate" || kind === "disable") {
      const r = await f.buyerModeration.createReport({ target_kind: kind === "disable" ? "USER" : "LISTING", target_id: kind === "disable" ? f.third : f.ids.listing, reason: "report", idempotency_key: "report" });
      const service = new ModerationService(db, { user_id: f.operator, session_id: f.operatorSession, operator: true });
      const input = { report_id: r.current.report_id, action: kind === "disable" ? "DISABLE_USER" as const : "HIDE_LISTING" as const, reason: "act", idempotency_key: "lost" };
      recovered = await service.act(input);
      expect(await f.operatorModeration.act(input)).toEqual(recovered);
      expect((await f.db.c.query('SELECT count(*)::int n FROM "ModerationAction"')).rows[0].n).toBe(1);
    } else {
      const service = new MessagesService(db, { user_id: f.ids.buyer, session_id: f.buyerSession });
      if (kind === "enquire" || kind === "enquire-duplicate") {
        const original = kind === "enquire-duplicate" ? await f.buyerMessages.enquire({ listing_id: f.ids.listing, idempotency_key: "original" }) : undefined;
        const input = { listing_id: f.ids.listing, idempotency_key: "lost" };
        recovered = await service.enquire(input);
        expect(await f.buyerMessages.enquire(input)).toEqual(recovered);
        if (original) expect(recovered.accepted.resource_id).toBe(original.accepted.resource_id);
        expect((await f.db.c.query('SELECT count(*)::int n FROM "Conversation"')).rows[0].n).toBe(1);
        expect((await f.db.c.query('SELECT count(*)::int n FROM "Message" WHERE kind=\'SYSTEM\'')).rows[0].n).toBe(1);
        expect((await f.db.c.query('SELECT count(*)::int n FROM "ReadWatermark"')).rows[0].n).toBe(1);
      } else {
        const c = (await f.buyerMessages.enquire({ listing_id: f.ids.listing, idempotency_key: "thread" })).current.conversation_id;
        const input = { conversation_id: c, body: "once", idempotency_key: "lost" };
        recovered = await service.send(input);
        const concurrent = await Promise.all([f.buyerMessages.send(input), f.buyerMessages.send(input)]);
        expect(concurrent).toEqual([recovered, recovered]);
        await expect(f.buyerMessages.send({ ...input, body: "changed" })).rejects.toThrow("IDEMPOTENCY_CONFLICT");
        expect((await f.db.c.query('SELECT count(*)::int n FROM "Message" WHERE kind=\'TEXT\'')).rows[0].n).toBe(1);
      }
    }
    expect((await f.db.c.query('SELECT id,resource_id FROM "MutationReceipt" WHERE client_key=\'lost\'')).rows).toEqual([{ id: recovered.receipt_id, resource_id: recovered.accepted.resource_id }]);
  } finally { await f.close(); }
});

const stages = [
  ["HIDE_LISTING", 'INSERT INTO "ModerationAction"'],
  ["HIDE_LISTING", 'UPDATE "Report"'],
  ["HIDE_LISTING", 'UPDATE "Listing"'],
  ["DISABLE_USER", 'UPDATE "User"'],
  ["DISABLE_USER", 'UPDATE "Session"'],
  ["DISABLE_USER", 'INSERT INTO "MutationReceipt"'],
  ["DISABLE_USER", 'SELECT seal_write_v1'],
] as const;
test.each(stages)("T05 %s rollback after %s leaves no partial effect and same-key retry succeeds", async (action, stage) => {
  const f = await socialFixture();
  try {
    const r = await f.buyerModeration.createReport({ target_kind: action === "HIDE_LISTING" ? "LISTING" : "USER", target_id: action === "HIDE_LISTING" ? f.ids.listing : f.third, reason: "report", idempotency_key: "report" });
    const before = (await f.db.c.query('SELECT row_to_json(u) v FROM "User" u ORDER BY id')).rows;
    const sessions = (await f.db.c.query('SELECT * FROM "Session" ORDER BY id')).rows;
    const input = { report_id: r.current.report_id, action, reason: "act", idempotency_key: "atomic" };
    const service = new ModerationService(transport(f.runtime, { failAfter: stage }), { user_id: f.operator, session_id: f.operatorSession, operator: true });
    await expect(service.act(input)).rejects.toThrow("INJECTED_PRECOMMIT_FAILURE");
    expect((await f.db.c.query('SELECT status FROM "Report" WHERE id=$1', [r.current.report_id])).rows[0].status).toBe("OPEN");
    expect((await f.db.c.query('SELECT status FROM "Listing" WHERE id=$1', [f.ids.listing])).rows[0].status).toBe("ACTIVE");
    expect((await f.db.c.query('SELECT row_to_json(u) v FROM "User" u ORDER BY id')).rows).toEqual(before);
    expect((await f.db.c.query('SELECT * FROM "Session" ORDER BY id')).rows).toEqual(sessions);
    expect((await f.db.c.query('SELECT count(*)::int n FROM "ModerationAction"')).rows[0].n).toBe(0);
    expect((await f.db.c.query('SELECT count(*)::int n FROM "MutationReceipt" WHERE command=\'ModerationAct.v1\'')).rows[0].n).toBe(0);
    const [first, second] = await Promise.all([f.operatorModeration.act(input), f.operatorModeration.act(input)]);
    expect(second).toEqual(first);
    expect((await f.db.c.query('SELECT count(*)::int n FROM "ModerationAction"')).rows[0].n).toBe(1);
    expect((await f.db.c.query('SELECT count(*)::int n FROM "MutationReceipt" WHERE command=\'ModerationAct.v1\'')).rows[0].n).toBe(1);
  } finally { await f.close(); }
});

test("T05 SQL rejects a service-side redirected target and rolls back the action", async () => {
  const f = await socialFixture();
  try {
    const r = await f.buyerModeration.createReport({ target_kind: "LISTING", target_id: f.ids.listing, reason: "report", idempotency_key: "report" });
    // Use an existing unrelated listing so this is a positive scope denial,
    // not an UPDATE that silently affects zero rows.
    const other = randomUUID();
    await f.db.c.query('BEGIN');
    await f.db.c.query('ALTER TABLE "Listing" DISABLE TRIGGER guard_admit');
    await f.db.c.query('INSERT INTO "Listing"(id,seller_id,variant_id,condition,quantity,unit_price_cents,status) VALUES ($1,$2,$3,\'NM\',0,150,\'ACTIVE\')', [other, f.ids.seller, f.ids.variant]);
    await f.db.c.query('SET CONSTRAINTS ALL IMMEDIATE');
    await f.db.c.query('ALTER TABLE "Listing" ENABLE TRIGGER guard_admit');
    await f.db.c.query('COMMIT');
    const service = new ModerationService(transport(f.runtime, { redirect: { from: f.ids.listing, to: other } }), { user_id: f.operator, session_id: f.operatorSession, operator: true });
    await expect(service.act({ report_id: r.current.report_id, action: "HIDE_LISTING", reason: "hide", idempotency_key: "redirect" })).rejects.toThrow("moderation scope denied");
    expect((await f.db.c.query('SELECT status FROM "Report" WHERE id=$1', [r.current.report_id])).rows[0].status).toBe("OPEN");
    expect((await f.db.c.query('SELECT count(*)::int n FROM "ModerationAction"')).rows[0].n).toBe(0);
    expect((await f.db.c.query('SELECT id,status FROM "Listing" ORDER BY id')).rows).toEqual([f.ids.listing, other].sort().map(id => ({ id, status: "ACTIVE" })));
  } finally { await f.close(); }
});
