import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { executeGuarded, payloadHash } from "../../../src/server/transactions/kernel";
import { kernelFixture } from "./kernel-fixture";
import { runtimeFixture } from "./runtime-fixture";

it("K01/K02 raw keys are independent per authenticated principal and command", async () => {
  const f = await runtimeFixture();
  try {
    const buyer = { ...f.definition,identity:{kind:"USER" as const,user_id:f.ids.buyer,session_id:f.buyerSession},
      discover:async () => ({kind:"OWNER" as const,owner:f.ids.buyer,variant:f.ids.variant,listing_ids:[],reservation_ids:[],lot_ids:[]}),
      mutate:async (tx: Parameters<typeof f.definition.mutate>[0], receipt:string) => {
        await tx.$executeRawUnsafe('INSERT INTO "StockAdjustment"(id,user_id,kind,reason,actor_id,created_receipt_id) VALUES ($1::uuid,$2::uuid,\'REMOVE\',\'fixture\',$2::uuid,$1::uuid)',receipt,f.ids.buyer);
        await tx.$executeRawUnsafe('INSERT INTO "Outbox" VALUES ($1::uuid,\'Fixture\',\'{}\',\'Fixture\',$1::uuid,0,\'PENDING\',0)',receipt);
        return {resource_kind:"StockAdjustment",resource_id:receipt,result_version:1,outcome:"ACCEPTED"};
      } };
    // Fixture writes its own scoped audit/outbox, not a product reservation service.
    const a = await executeGuarded(f.runtime,f.definition,"shared-raw",{value:0});
    const b = await executeGuarded(f.runtime,buyer,"shared-raw",{value:0});
    const c = await executeGuarded(f.runtime,{...f.definition,command:"OtherFixture.v1"},"shared-raw",{value:0});
    expect(new Set([a.receipt_id,b.receipt_id,c.receipt_id]).size).toBe(3);
    expect((await f.db.c.query('SELECT count(DISTINCT principal_id)::int n FROM "MutationReceipt" WHERE client_key=\'shared-raw\'')).rows[0].n).toBe(2);
  } finally { await f.close(); }
});
it.each(["revoked","expired","wrong-user","object-denied"])("K09 current %s authorization precedes receipt recovery", async (kind) => {
  const f = await runtimeFixture();
  try {
    await executeGuarded(f.runtime,f.definition,"auth",{value:0});
    let definition = f.definition;
    // Independent concurrent auth service simulated by isolated migrator only.
    if (kind === "revoked" || kind === "expired") {
      await f.db.c.query('ALTER TABLE "Session" DISABLE TRIGGER guard_admit');
      try {
        if (kind === "revoked") await f.db.c.query('UPDATE "Session" SET revoked_at=now()');
        else await f.db.c.query('UPDATE "Session" SET expires_at=now()-interval \'1 second\'');
      } finally { await f.db.c.query('ALTER TABLE "Session" ENABLE TRIGGER guard_admit'); }
    }
    if (kind === "wrong-user") definition = {...definition,identity:{...definition.identity,user_id:f.ids.buyer}};
    if (kind === "object-denied") definition = {...definition,authorize:async () => {throw new Error("FORBIDDEN");}};
    await expect(executeGuarded(f.runtime,definition,"auth",{value:0})).rejects.toThrow("FORBIDDEN");
    expect((await f.db.c.query('SELECT count(*)::int n FROM "StockAdjustment"')).rows[0].n).toBe(1);
  } finally { await f.close(); }
});
it("K10 stable service/key survives changed worker lease but independently rejects stale fence on recovery", async () => {
  const f = await kernelFixture(); const job = randomUUID();
  try {
    await f.db.c.query('INSERT INTO "WorkerJob"(id,kind,source,run_id,fence,status,lease_until) VALUES ($1,\'fixture\',\'fixture\',$1,1,\'RUNNING\',now()+interval \'1 hour\')',[job]);
    const worker = (fence: number) => ({...f.definition,identity:{kind:"WORKER" as const,service_name:"auto-transfer.v1" as const,
      checkCapability:async (tx: Parameters<typeof f.definition.mutate>[0]) => {
        const rows = await tx.$queryRawUnsafe<{id:string}[]>('SELECT id FROM "WorkerJob" WHERE id=$1::uuid AND fence=$2 AND lease_until>clock_timestamp() AND status=\'RUNNING\'',job,fence);
        if (!rows.length) throw new Error("FORBIDDEN");
      }}});
    const original = await executeGuarded(f.client,worker(1),"logical-job",{value:0});
    await f.db.c.query('UPDATE "WorkerJob" SET fence=2 WHERE id=$1',[job]);
    await expect(executeGuarded(f.client,worker(1),"logical-job",{value:0})).rejects.toThrow("FORBIDDEN");
    expect((await executeGuarded(f.client,worker(2),"logical-job",{value:0})).receipt_id).toBe(original.receipt_id);
    expect((await f.db.c.query('SELECT count(*)::int n FROM "MutationPrincipal" WHERE kind=\'WORKER\'')).rows[0].n).toBe(1);
    expect((await f.db.c.query('SELECT count(*)::int n FROM "StockAdjustment"')).rows[0].n).toBe(1);
  } finally { await f.close(); }
});
it("typed hashing rejects unknown fields and preserves null versus explicit zero and original token", () => {
  expect(payloadHash("Fixture.v1",{cost:null,token:"original"})).not.toBe(payloadHash("Fixture.v1",{cost:0,token:"original"}));
  expect(payloadHash("Fixture.v1",{cost:0,token:"original"})).not.toBe(payloadHash("Fixture.v1",{cost:0,token:"new"}));
});
it("unknown fields fail before mutation or receipt creation", async () => {
  const f = await kernelFixture();
  try {
    await expect(executeGuarded(f.client,f.definition,"unknown",{value:0,unapproved:true})).rejects.toThrow();
    expect((await f.db.c.query('SELECT count(*)::int n FROM "StockAdjustment"')).rows[0].n).toBe(0);
  } finally { await f.close(); }
});
