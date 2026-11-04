// Diagnostic only: records current contract incompatibilities. This is NOT a
// passing deletion acceptance suite and must not freeze these gaps as desired behavior.
import { randomUUID } from "node:crypto";
import type { z } from "zod";
import { SellerReservationSchema } from "../../../src/contracts/deals";
import { ThreadSchema, ThreadSummarySchema } from "../../../src/contracts/social";
import { database, seed } from "../../../tests/db/schema/fixtures";

const uuid = () => randomUUID();
const thread = { conversation_id: uuid(), listing_id: null, buyer_id: uuid(), seller_id: null, unread_count: 0 };
const business = {
  reservation_id: uuid(), variant_id: uuid(), condition: "NM", quantity: 2,
  agreed_unit_price_cents: "150", status: "COMPLETED", sold_at: "2026-01-01T00:00:00.000000Z",
};
function issues<T>(result: z.ZodSafeParseResult<T>) {
  return result.success ? [] : result.error.issues.map(({ path, code }) => ({ path, code }));
}
async function main() {
  const db = await database();
  try {
    const ids = await seed(db.c);
    const conversation = uuid();
    await db.c.query('INSERT INTO "Conversation"(id,listing_id,buyer_id,seller_id) VALUES($1,$2,$3,$4)', [conversation, ids.listing, ids.buyer, ids.seller]);
    await db.c.query('INSERT INTO "Message"(id,conversation_id,sender_id,kind,body) VALUES($1,$2,$3,\'TEXT\',\'counterpart authored synthetic message\')', [uuid(), conversation, ids.buyer]);
    const columns = (await db.c.query(`SELECT column_name,is_nullable FROM information_schema.columns WHERE table_schema=$1 AND table_name='Conversation' ORDER BY ordinal_position`, [db.schema])).rows;
    const fks = (await db.c.query(`SELECT conname,pg_get_constraintdef(oid) definition FROM pg_constraint WHERE conrelid='"Conversation"'::regclass AND contype='f' ORDER BY conname`)).rows;
    const errors: Record<string,string> = {};
    for (const column of ["listing_id", "seller_id", "buyer_id"]) {
      try {
        await db.c.query(`UPDATE "Conversation" SET ${column}=NULL WHERE id=$1`, [conversation]);
        errors[column] = "ACCEPTED";
      } catch (error) {
        errors[column] = (error as {code?:string}).code ?? "UNKNOWN";
      }
    }
    // The current read path is an inner Listing join. The catalogue and NOT NULL
    // failures prove why a schema-only detach cannot preserve this read contract.
    const survivorMessages = (await db.c.query('SELECT count(*)::int n FROM "Message" WHERE conversation_id=$1 AND sender_id=$2', [conversation, ids.buyer])).rows[0].n;
    const report = {
      meaning: "CURRENT CONTRACT DIAGNOSTIC ONLY; deletion implementation/acceptance NOT DONE",
      postgres: (await db.c.query("SHOW server_version_num")).rows[0].server_version_num,
      sellerMinimalBusinessDtoIssues: issues(SellerReservationSchema.safeParse(business)),
      detachedThreadDtoIssues: issues(ThreadSchema.safeParse({ ...thread, messages: [] })),
      detachedThreadSummaryDtoIssues: issues(ThreadSummarySchema.safeParse({ ...thread, last_message_at: null })),
      conversationColumns: columns, conversationForeignKeys: fks, detachSqlStates: errors,
      survivorAuthoredMessagesBeforeDeletion: survivorMessages,
      runtimeSecurityProof: false, migration025Created: false,
    };
    console.log(JSON.stringify(report, null, 2));
  } finally { await db.close(); }
}
await main();
