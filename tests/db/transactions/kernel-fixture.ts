import { randomUUID } from "node:crypto";
import { PrismaPg } from "@prisma/adapter-pg";
import { z } from "zod";
import { PrismaClient } from "../../../src/server/generated/prisma/client";
import type { Tx } from "../../../src/server/transactions/locks";
import { database, seed } from "../schema/fixtures";
export async function kernelFixture(connectionString?: string) {
  const db = await database(); const ids = await seed(db.c); const session = randomUUID();
  await db.c.query('INSERT INTO "Session" VALUES ($1,$2,\'hash\',now()+interval \'1 hour\',NULL)',[session,ids.seller]);
  const client = new PrismaClient({ adapter: new PrismaPg({ connectionString: connectionString ?? process.env.TEST_DATABASE_URL, options: `-c search_path=${db.schema}` },{ schema: db.schema }) });
  const definition = {
    command: "Fixture.v1", schema: z.strictObject({ value: z.number().int() }),
    identity: { kind: "USER" as const, user_id: ids.seller, session_id: session },
    discover: async () => ({ kind: "OWNER" as const, owner: ids.seller, variant: ids.variant, listing_ids: [ids.listing], reservation_ids: [ids.reservation], lot_ids: [ids.lot] }),
    authorize: async () => {}, validateNew: async () => {},
    mutate: async (tx: Tx, receipt: string) => {
      await tx.$executeRawUnsafe('INSERT INTO "StockAdjustment"(id,user_id,kind,reason,actor_id,created_receipt_id) VALUES ($1::uuid,$2::uuid,\'REMOVE\',\'fixture\',$2::uuid,$1::uuid)',receipt,ids.seller);
      await tx.$executeRawUnsafe('INSERT INTO "Outbox" VALUES ($1::uuid,\'Fixture\',\'{}\',\'Fixture\',$1::uuid,0,\'PENDING\',0)',receipt);
      return { resource_kind: "StockAdjustment", resource_id: receipt, result_version: 1, outcome: "ACCEPTED" };
    },
    project: async (tx: Tx, accepted: { resource_id: string }) => {
      const result = await tx.$queryRawUnsafe<{ id: string }[]>('SELECT id FROM "StockAdjustment" WHERE id=$1::uuid',accepted.resource_id);
      if (result.length !== 1) throw new Error("business reconciliation failed");
      return { exists: true };
    },
  };
  return { db, ids, session, client, definition, close: async () => { await client.$disconnect(); await db.close(); } };
}
