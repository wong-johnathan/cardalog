import { expect, test } from "vitest";
import { MarkReadRequestSchema, MessageSchema } from "../../../src/contracts/social";

const id = "f9c214df-fb86-8012-2414-b7c203ff0b4c";
const conversation = "11111111-1111-4111-8111-111111111111";
const input = { conversation_id: conversation, last_read_message_id: id, idempotency_key: "system-ack" };

test("read input accepts exactly the PostgreSQL message identity emitted by the DTO", () => {
  const message = MessageSchema.parse({ message_id: id, conversation_id: conversation, sender_id: null, kind: "SYSTEM", body: null, created_at: "2026-10-28T00:00:00.000Z" });
  expect(MarkReadRequestSchema.parse({ ...input, last_read_message_id: message.message_id })).toEqual(input);
  expect(MarkReadRequestSchema.parse({ ...input, last_read_message_id: id.toUpperCase() }).last_read_message_id).toBe(id.toUpperCase());
});

test.each(["", "not-a-uuid", `${id}0`, id.replaceAll("-", ""), ` ${id}`, `${id}\n`])("rejects malformed read message id %j", last_read_message_id => {
  expect(MarkReadRequestSchema.safeParse({ ...input, last_read_message_id }).success).toBe(false);
});

test.each([{ user_id: conversation }, { created_at: "2099-01-01T00:00:00Z" }, { sender_id: conversation }])("rejects asserted read authority %j", extra => {
  expect(MarkReadRequestSchema.safeParse({ ...input, ...extra }).success).toBe(false);
});
