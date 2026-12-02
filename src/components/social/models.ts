import { z } from "zod";
import { DetachedThreadSchema, DetachedThreadSummarySchema, ThreadSchema, ThreadSummarySchema, type Thread, type DetachedThread } from "../../contracts/social";

export const ThreadViewSchema = z.union([ThreadSchema, DetachedThreadSchema]);
export const ThreadListSchema = z.array(z.union([ThreadSummarySchema, DetachedThreadSummarySchema]));
export type ThreadView = z.infer<typeof ThreadViewSchema>;
export type ThreadSummaryView = z.infer<typeof ThreadListSchema>[number];

export function belongsToActor(thread: ThreadView | ThreadSummaryView, actorId: string): boolean {
  return "state" in thread ? thread.owner_id === actorId : thread.buyer_id === actorId || thread.seller_id === actorId;
}

export function latestReadableMessage(thread: Thread | DetachedThread, actorId: string): string | undefined {
  if (!belongsToActor(thread, actorId) || thread.unread_count === 0) return undefined;
  if ("state" in thread) {
    return [...thread.messages].reverse().find(message => message.author_kind !== "OWNER")?.message_id;
  }
  return [...thread.messages].reverse().find(message =>
    message.sender_id ? message.sender_id !== actorId : (message.kind === "SYSTEM" && thread.buyer_id !== actorId),
  )?.message_id;
}
