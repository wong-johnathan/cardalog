import "server-only";
import { createHash } from "node:crypto";
import type { PrismaClient } from "../generated/prisma/client";
import { executeGuarded } from "../transactions/kernel";
import type { LockPlan, Tx } from "../transactions/locks";
import type { AcceptedEffect } from "../../contracts/domain/mutations";
import {
  EnquireRequestSchema, MarkReadRequestSchema, MessageSchema, SendMessageRequestSchema,
  ThreadSchema, ThreadSummarySchema, DetachedThreadSchema, DetachedThreadSummarySchema,
  type DetachedThread, type DetachedThreadSummary, type EnquireRequest, type MarkReadRequest,
  type SendMessageRequest, type Thread, type ThreadSummary,
} from "../../contracts/social";

export type MessagesActor = Readonly<{ user_id: string; session_id: string }>;

const MESSAGE_COMMANDS = { enquire: "MessageEnquire.v1", send: "MessageSend.v1", read: "MessageRead.v1" } as const;

// Matches pg md5(receipt_id::text || 'sys')::uuid (canonical lowercase uuid text).
function systemMessageId(receiptId: string): string {
  const hex = createHash("md5").update(receiptId + "sys").digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

type ConversationRow = { id: string; listing_id: string; buyer_id: string; seller_id: string; variant_id: string };

// Participant-scoped message transport. Every write is authorized per
// participant per object: a non-participant cannot read or send, and must not
// learn that a thread exists (404, not 403).
// B6 currently emits only one SYSTEM kind: the buyer-originated enquiry event
// in enquire(). It is other-party content for the seller, not for its creator.
// AC-029 and contracts/B6.md exclude own events for both counts and read ACKs.
export class MessagesService {
  constructor(private readonly db: PrismaClient, private readonly actor: MessagesActor) {}

  private async conversation(tx: Tx, id: string): Promise<ConversationRow | null> {
    const rows = await tx.$queryRawUnsafe<ConversationRow[]>(
      'SELECT c.id, c.listing_id, c.buyer_id, c.seller_id, l.variant_id FROM "Conversation" c JOIN "Listing" l ON l.id = c.listing_id WHERE c.id = $1::uuid', id);
    return rows[0] ?? null;
  }

  // Only reveal existence to a participant; non-participants get NOT_FOUND.
  private async requireParticipant(tx: Tx, conversationId: string): Promise<ConversationRow> {
    const row = await this.conversation(tx, conversationId);
    if (!row || (row.buyer_id !== this.actor.user_id && row.seller_id !== this.actor.user_id)) throw new Error("NOT_FOUND");
    return row;
  }

  async enquire(raw: EnquireRequest) {
    const input = EnquireRequestSchema.parse(raw);
    return executeGuarded(this.db, {
      command: MESSAGE_COMMANDS.enquire, schema: EnquireRequestSchema,
      identity: { kind: "USER", ...this.actor },
      discover: async (tx): Promise<LockPlan> => {
        const rows = await tx.$queryRawUnsafe<{ seller_id: string; variant_id: string }[]>(
          'SELECT seller_id, variant_id FROM "Listing" WHERE id = $1::uuid', input.listing_id);
        const listing = rows[0];
        if (!listing) throw new Error("NOT_FOUND");
        if (listing.seller_id === this.actor.user_id) throw new Error("FORBIDDEN");
        return { kind: "MESSAGE", seller: listing.seller_id, buyer: this.actor.user_id, variant: listing.variant_id, listing: input.listing_id, conversation_id: null, listing_ids: [input.listing_id], reservation_ids: [], lot_ids: [] };
      },
      authorize: async (tx) => { void tx; },
      validateNew: async (tx) => { void tx; },
      mutate: async (tx, id) => {
        // Entry holds the sorted buyer/seller User locks. Re-read business
        // identity after admission so concurrent new keys reuse the winner.
        const existing = await tx.$queryRawUnsafe<{ id: string }[]>(
          'SELECT id FROM "Conversation" WHERE listing_id=$1::uuid AND buyer_id=$2::uuid', input.listing_id, this.actor.user_id);
        if (existing[0]) return { resource_kind: "Conversation", resource_id: existing[0].id, result_version: 0, outcome: "ACCEPTED" };
        const rows = await tx.$queryRawUnsafe<{ seller_id: string }[]>(
          'SELECT seller_id FROM "Listing" WHERE id = $1::uuid', input.listing_id);
        const seller = rows[0]!.seller_id;
        const sysId = systemMessageId(id);
        await tx.$executeRawUnsafe(
          'INSERT INTO "Conversation"(id, listing_id, buyer_id, seller_id) VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid)',
          id, input.listing_id, this.actor.user_id, seller);
        await tx.$executeRawUnsafe(
          'INSERT INTO "Message"(id, conversation_id, sender_id, kind, body) VALUES ($1::uuid, $2::uuid, NULL, \'SYSTEM\', NULL)',
          sysId, id);
        await tx.$executeRawUnsafe(
          'INSERT INTO "ReadWatermark"(user_id, conversation_id, last_read_message_id) VALUES ($1::uuid, $2::uuid, $3::uuid)',
          this.actor.user_id, id, sysId);
        return { resource_kind: "Conversation", resource_id: id, result_version: 0, outcome: "ACCEPTED" };
      },
      project: async (tx, accepted: AcceptedEffect) => this.threadByConversation(tx, accepted.resource_id),
    }, input.idempotency_key, input);
  }

  async send(raw: SendMessageRequest) {
    const input = SendMessageRequestSchema.parse(raw);
    return executeGuarded(this.db, {
      command: MESSAGE_COMMANDS.send, schema: SendMessageRequestSchema,
      identity: { kind: "USER", ...this.actor },
      discover: async (tx): Promise<LockPlan> => {
        const c = await this.requireParticipant(tx, input.conversation_id);
        return { kind: "MESSAGE", seller: c.seller_id, buyer: c.buyer_id, variant: c.variant_id, listing: c.listing_id, conversation_id: c.id, listing_ids: [c.listing_id], reservation_ids: [], lot_ids: [] };
      },
      authorize: async (tx) => { await this.requireParticipant(tx, input.conversation_id); },
      validateNew: async (tx) => { void tx; },
      mutate: async (tx, id) => {
        await tx.$executeRawUnsafe(
          'INSERT INTO "Message"(id, conversation_id, sender_id, kind, body) VALUES ($1::uuid, $2::uuid, $3::uuid, \'TEXT\', $4::text)',
          id, input.conversation_id, this.actor.user_id, input.body);
        return { resource_kind: "Message", resource_id: id, result_version: 0, outcome: "ACCEPTED" };
      },
      project: async (tx) => this.threadByConversation(tx, input.conversation_id),
    }, input.idempotency_key, input);
  }

  async read(raw: MarkReadRequest) {
    const input = MarkReadRequestSchema.parse(raw);
    if(!await this.conversation(this.db as unknown as Tx,input.conversation_id)) {
      return this.db.$transaction(async tx=>{
        const [row]=await tx.$queryRawUnsafe<{receipt_id:string}[]>('SELECT detached_ack_v1($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::text) receipt_id',this.actor.user_id,this.actor.session_id,input.conversation_id,input.last_read_message_id,input.idempotency_key);
        return {receipt_id:row!.receipt_id,current:await this.detachedThread(tx,input.conversation_id)};
      },{isolationLevel:'ReadCommitted'});
    }
    return executeGuarded(this.db, {
      command: MESSAGE_COMMANDS.read, schema: MarkReadRequestSchema,
      identity: { kind: "USER", ...this.actor },
      discover: async (tx): Promise<LockPlan> => {
        const c = await this.requireParticipant(tx, input.conversation_id);
        return { kind: "MESSAGE", seller: c.seller_id, buyer: c.buyer_id, variant: c.variant_id, listing: c.listing_id, conversation_id: c.id, listing_ids: [c.listing_id], reservation_ids: [], lot_ids: [] };
      },
      authorize: async (tx) => { await this.requireParticipant(tx, input.conversation_id); },
      validateNew: async (tx) => {
        // An ACK names a displayed event, not an asserted timestamp or owner.
        // Resolve its eligibility inside the admitted transaction, after locks.
        const rows = await tx.$queryRawUnsafe<{ id: string }[]>(
          `SELECT m.id FROM "Message" m JOIN "Conversation" c ON c.id = m.conversation_id
           WHERE m.id = $1::uuid AND m.conversation_id = $2::uuid
            AND (m.sender_id <> $3::uuid OR (m.kind = 'SYSTEM' AND m.sender_id IS NULL AND c.buyer_id <> $3::uuid))`,
          input.last_read_message_id, input.conversation_id, this.actor.user_id);
        if (!rows.length) throw new Error("NOT_FOUND");
      },
      mutate: async (tx, id) => {
        void id;
        await tx.$executeRawUnsafe(
          `INSERT INTO "ReadWatermark"(user_id, conversation_id, last_read_message_id)
           SELECT $1::uuid, $2::uuid, id FROM "Message" WHERE id = $3::uuid AND conversation_id = $2::uuid
           ON CONFLICT (user_id, conversation_id) DO UPDATE SET last_read_message_id =
             CASE WHEN (SELECT (candidate.created_at, candidate.id) > (previous.created_at, previous.id)
                        FROM "Message" candidate, "Message" previous
                        WHERE candidate.id = EXCLUDED.last_read_message_id AND previous.id = "ReadWatermark".last_read_message_id)
                  THEN EXCLUDED.last_read_message_id ELSE "ReadWatermark".last_read_message_id END`,
          this.actor.user_id, input.conversation_id, input.last_read_message_id);
        return { resource_kind: "ReadWatermark", resource_id: input.conversation_id, result_version: 0, outcome: "ACCEPTED" };
      },
      project: async (tx) => this.threadByConversation(tx, input.conversation_id),
    }, input.idempotency_key, input);
  }

  async listThreads(): Promise<(ThreadSummary|DetachedThreadSummary)[]> {
    const rows = await this.db.$queryRawUnsafe<{ conversation_id: string; listing_id: string; buyer_id: string; seller_id: string; unread_count: bigint; last_message_at: Date | null }[]>(
      `SELECT c.id conversation_id, c.listing_id, c.buyer_id, c.seller_id,
        (SELECT count(*)::bigint FROM "Message" m LEFT JOIN "ReadWatermark" w ON w.user_id = $1::uuid AND w.conversation_id = c.id
         LEFT JOIN "Message" wm ON wm.id = w.last_read_message_id
         WHERE m.conversation_id = c.id AND (m.sender_id <> $1::uuid OR (m.kind = 'SYSTEM' AND m.sender_id IS NULL AND c.buyer_id <> $1::uuid))
           AND (w.last_read_message_id IS NULL OR (m.created_at > wm.created_at OR (m.created_at = wm.created_at AND m.id > wm.id)))) unread_count,
        (SELECT max(created_at) FROM "Message" WHERE conversation_id = c.id) last_message_at
       FROM "Conversation" c WHERE c.buyer_id = $1::uuid OR c.seller_id = $1::uuid ORDER BY last_message_at DESC NULLS LAST`,
      this.actor.user_id);
    const active=rows.map((r) => ThreadSummarySchema.parse({
      conversation_id: r.conversation_id, listing_id: r.listing_id, buyer_id: r.buyer_id, seller_id: r.seller_id,
      unread_count: Number(r.unread_count), last_message_at: r.last_message_at ? r.last_message_at.toISOString() : null,
    }));
    const detached=await this.db.$queryRawUnsafe<{projection:unknown}[]>(`SELECT jsonb_build_object(
      'state','DETACHED_DELETED_COUNTERPARTY','conversation_id',c.id,'owner_id',c.owner_id,'owner_role',c.owner_role,'variant_id',c.variant_id,
      'last_message_at',to_char((SELECT max(created_at) FROM "CounterpartMessage" WHERE conversation_id=c.id) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
      'unread_count',(SELECT count(*) FROM "CounterpartMessage" m LEFT JOIN "CounterpartReadWatermark" w ON w.owner_id=c.owner_id AND w.conversation_id=c.id
        LEFT JOIN "CounterpartMessage" wm ON wm.id=w.last_read_message_id WHERE m.conversation_id=c.id AND m.author_kind<>'OWNER' AND (wm.id IS NULL OR (m.created_at,m.id)>(wm.created_at,wm.id)))) projection
      FROM "CounterpartConversation" c WHERE c.owner_id=$1::uuid`,this.actor.user_id);
    return [...active,...detached.map(r=>DetachedThreadSummarySchema.parse(r.projection))];
  }

  async readThread(conversationId: string): Promise<Thread|DetachedThread> {
    if(!await this.conversation(this.db as unknown as Tx,conversationId)) {
      return this.detachedThread(this.db as unknown as Tx,conversationId);
    }
    return this.threadByConversation(this.db as unknown as Tx, conversationId);
  }

  private async detachedThread(tx:Tx,id:string):Promise<DetachedThread> {
    const [row]=await tx.$queryRawUnsafe<{projection:unknown}[]>(`SELECT jsonb_build_object(
      'state','DETACHED_DELETED_COUNTERPARTY','conversation_id',c.id,'owner_id',c.owner_id,'owner_role',c.owner_role,'variant_id',c.variant_id,
      'messages',coalesce((SELECT jsonb_agg(jsonb_build_object('message_id',m.id,'conversation_id',c.id,'author_kind',m.author_kind,'kind',m.kind,'body',m.body,
        'created_at',to_char(m.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')) ORDER BY m.created_at,m.id) FROM "CounterpartMessage" m WHERE m.conversation_id=c.id),'[]'::jsonb),
      'unread_count',(SELECT count(*) FROM "CounterpartMessage" m LEFT JOIN "CounterpartReadWatermark" w ON w.owner_id=c.owner_id AND w.conversation_id=c.id
        LEFT JOIN "CounterpartMessage" wm ON wm.id=w.last_read_message_id WHERE m.conversation_id=c.id AND m.author_kind<>'OWNER' AND (wm.id IS NULL OR (m.created_at,m.id)>(wm.created_at,wm.id)))) projection
      FROM "CounterpartConversation" c WHERE c.id=$1::uuid AND c.owner_id=$2::uuid`,id,this.actor.user_id);
    if(!row) throw new Error('NOT_FOUND');
    return DetachedThreadSchema.parse(row.projection);
  }

  private async threadByConversation(tx: Tx, conversationId: string): Promise<Thread> {
    const c = await this.requireParticipant(tx, conversationId);
    const messages = await tx.$queryRawUnsafe<{ id: string; conversation_id: string; sender_id: string | null; kind: string; body: string | null; created_at: Date }[]>(
      'SELECT id, conversation_id, sender_id, kind, body, created_at FROM "Message" WHERE conversation_id = $1::uuid ORDER BY created_at, id', conversationId);
    const unread = await tx.$queryRawUnsafe<{ n: bigint }[]>(
      `SELECT count(*)::bigint n FROM "Message" m LEFT JOIN "ReadWatermark" w ON w.user_id = $1::uuid AND w.conversation_id = $2::uuid
       LEFT JOIN "Message" wm ON wm.id = w.last_read_message_id
       WHERE m.conversation_id = $2::uuid AND (m.sender_id <> $1::uuid OR (m.kind = 'SYSTEM' AND m.sender_id IS NULL AND $3::uuid <> $1::uuid))
         AND (w.last_read_message_id IS NULL OR (m.created_at > wm.created_at OR (m.created_at = wm.created_at AND m.id > wm.id)))`,
      this.actor.user_id, conversationId, c.buyer_id);
    const parsed = messages.map((m) => MessageSchema.parse({ message_id: m.id, conversation_id: m.conversation_id, sender_id: m.sender_id, kind: m.kind, body: m.body, created_at: m.created_at.toISOString() }));
    return ThreadSchema.parse({ conversation_id: c.id, listing_id: c.listing_id, buyer_id: c.buyer_id, seller_id: c.seller_id, unread_count: Number(unread[0]!.n), messages: parsed });
  }
}
