import { randomBytes, randomUUID } from "node:crypto";
import { PrismaPg } from "@prisma/adapter-pg";
import pg from "pg";
import { expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { PrismaClient } from "../../../src/server/generated/prisma/client";
import { executeGuarded } from "../../../src/server/transactions/kernel";
import { kernelFixture } from "./kernel-fixture";

// Disposable privilege candidate, NOT a production provisioning recipe or a
// claim that grants distinguish trusted TypeScript from SQL using the same role.
async function runtimeFixture() {
  const f = await kernelFixture();
  const role = `runtime_${randomUUID().replaceAll("-", "")}`;
  const password = randomBytes(24).toString("hex");
  const owner = (await f.db.c.query("SELECT current_user AS name")).rows[0].name as string;
  await f.db.c.query(`CREATE ROLE "${role}" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS PASSWORD '${password}'`);
  try {
    await f.db.c.query(`GRANT USAGE ON SCHEMA "${f.db.schema}" TO "${role}"`);
    await f.db.c.query(`GRANT EXECUTE ON FUNCTION require_read_committed_v1() TO "${role}"`);
    const tables = (await f.db.c.query('SELECT tablename FROM pg_tables WHERE schemaname=$1 AND tablename<>\'RetainedEvidence\'', [f.db.schema])).rows.map((row) => `"${row.tablename as string}"`).join(",");
    await f.db.c.query(`GRANT SELECT ON ${tables} TO "${role}"`);
    await f.db.c.query(`GRANT INSERT ON "MutationPrincipal","MutationReceipt","StockVersion","StockAdjustment","Outbox","Listing" TO "${role}"`);
    await f.db.c.query(`GRANT UPDATE ON "User","StockVersion","Listing","Reservation","Lot" TO "${role}"`);
    const url = new URL(process.env.TEST_DATABASE_URL!); url.username = role; url.password = password;
    const settings = { connectionString: url.toString(), options: `-c search_path=${f.db.schema}` };
    const client = new PrismaClient({ adapter: new PrismaPg(settings, { schema: f.db.schema }) });
    const a = new pg.Client(settings); const b = new pg.Client(settings);
    await a.connect(); await b.connect();
    return { ...f, role, owner, runtime: client, a, b, close: async () => {
      await client.$disconnect(); await a.end(); await b.end();
      await f.db.c.query(`DROP OWNED BY "${role}"`); await f.db.c.query(`DROP ROLE "${role}"`); await f.close();
    } };
  } catch (error) { await f.db.c.query(`DROP OWNED BY "${role}"`); await f.db.c.query(`DROP ROLE "${role}"`); await f.close(); throw error; }
}

it("nonowner runtime executes legitimate concurrent guarded mutations but cannot DDL, disable constraints, assume owner or read retention ciphertext", async () => {
  const f = await runtimeFixture();
  try {
    const current = (await f.a.query("SELECT current_user AS name")).rows[0].name;
    expect(current).toBe(f.role); expect(current).not.toBe(f.owner);
    const result = await Promise.all([executeGuarded(f.runtime, f.definition, "runtime-one", { value: 0 }), executeGuarded(f.runtime, f.definition, "runtime-two", { value: 0 })]);
    expect(new Set(result.map((r) => r.receipt_id)).size).toBe(2);
    for (const sql of ['CREATE TABLE forbidden(id int)', 'ALTER TABLE "Lot" DISABLE TRIGGER ALL', "SET session_replication_role=replica", `SET ROLE "${f.owner}"`, 'TRUNCATE "Lot"', 'SELECT * FROM "RetainedEvidence"']) {
      await expect(f.a.query(sql)).rejects.toMatchObject({ code: "42501" });
    }
    expect((await f.db.c.query('SELECT count(*)::int n FROM "StockAdjustment"')).rows[0].n).toBe(2);
  } finally { await f.close(); }
});

it("restricted direct concurrent writers cannot bypass stock serialization and overcommit a seller", async () => {
  const f = await runtimeFixture();
  try {
    // Two actual restricted sessions bypass the TypeScript convention. Validate
    // both uncommitted snapshots before either commit; no sleeps/mock outcomes.
    for (const c of [f.a, f.b]) {
      await c.query("BEGIN");
      await c.query("SET LOCAL lock_timeout='2s'");
      await c.query('INSERT INTO "Listing"(id,seller_id,variant_id,condition,quantity,unit_price_cents,status) VALUES ($1,$2,$3,\'NM\',2,150,\'ACTIVE\')', [randomUUID(), f.ids.seller, f.ids.variant]);
      await c.query("SET CONSTRAINTS ALL IMMEDIATE");
    }
    const commits = await Promise.allSettled([f.a.query("COMMIT"), f.b.query("COMMIT")]);
    await f.a.query("ROLLBACK"); await f.b.query("ROLLBACK");
    const rows = (await f.db.c.query(`SELECT
      (SELECT sum(quantity)::int FROM "Lot") owned,
      (SELECT sum(quantity)::int FROM "Listing" WHERE status='ACTIVE') offered,
      (SELECT sum(quantity)::int FROM "Reservation" WHERE status='PENDING') pinned`)).rows[0];
    console.log("Restricted direct-writer acceptance:", { committed: commits.filter((r) => r.status === "fulfilled").length, ...rows });
    // A green DDL-denial test is not the required guarded-write boundary.
    expect(rows.offered + rows.pinned, "runtime credential bypassed kernel locks; lead/CTO boundary decision required").toBeLessThanOrEqual(rows.owned);
  } finally { await f.close(); }
});
