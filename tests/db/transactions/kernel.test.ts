import { randomUUID } from "node:crypto";
import { PrismaPg } from "@prisma/adapter-pg";
import { z } from "zod";
import { describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { PrismaClient } from "../../../src/server/generated/prisma/client";
import { executeGuarded } from "../../../src/server/transactions/kernel";
import { database, seed } from "../schema/fixtures";

describe("real Prisma guarded scoped receipts", () => {
  it("converges parallel requests; recovers before new validation; rejects changed payload and disabled auth", async () => {
    const db = await database();
    const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.TEST_DATABASE_URL, options: `-c search_path=${db.schema}` }, { schema: db.schema }) });
    try {
      const ids = await seed(db.c); const session = randomUUID();
      await db.c.query('INSERT INTO "Session" VALUES ($1,$2,\'hash\',now()+interval \'1 hour\',NULL)', [session,ids.seller]);
      let fresh = true; let writes = 0;
      const definition = {
        command: "Fixture.v1", schema: z.strictObject({ value: z.number().int(), preview: z.string() }),
        identity: { kind: "USER" as const, user_id: ids.seller, session_id: session },
        discover: async () => ({ kind: "OWNER" as const, owner: ids.seller, variant: ids.variant, listing_ids: [ids.listing], reservation_ids: [ids.reservation], lot_ids: [ids.lot] }),
        authorize: async () => {},
        validateNew: async () => { if (!fresh) throw new Error("PREVIEW_STALE"); },
        mutate: async (tx: Parameters<Parameters<typeof prisma.$transaction>[0]>[0], receipt: string) => {
          writes++;
          await tx.$executeRawUnsafe('INSERT INTO "Outbox" VALUES ($1,\'Fixture\',\'{}\',\'Fixture\',$1,0,\'PENDING\',0)', receipt);
          return { resource_kind: "Outbox", resource_id: receipt, result_version: 1, outcome: "ACCEPTED" };
        },
        project: async (tx: Parameters<Parameters<typeof prisma.$transaction>[0]>[0], accepted: { resource_id: string }) => {
          const rows = await tx.$queryRawUnsafe<{ id: string }[]>('SELECT id FROM "Outbox" WHERE id=$1::uuid', accepted.resource_id);
          if (rows.length !== 1) throw new Error("business reconciliation failed");
          return { exists: true };
        },
      };
      const input = { value: 0, preview: "original" };
      const [a,b] = await Promise.all([executeGuarded(prisma,definition,"same",input),executeGuarded(prisma,definition,"same",input)]);
      expect(a.receipt_id).toBe(b.receipt_id); expect(writes).toBe(1);
      fresh = false;
      expect((await executeGuarded(prisma,definition,"same",input)).receipt_id).toBe(a.receipt_id);
      await expect(executeGuarded(prisma,definition,"same",{ ...input, value: 1 })).rejects.toThrow("IDEMPOTENCY_CONFLICT");
      await db.c.query('UPDATE "User" SET disabled_at=now() WHERE id=$1', [ids.seller]);
      await expect(executeGuarded(prisma,definition,"same",input)).rejects.toThrow("FORBIDDEN");
    } finally { await prisma.$disconnect(); await db.close(); }
  });
});
