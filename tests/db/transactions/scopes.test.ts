import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { executeGuarded, payloadHash } from "../../../src/server/transactions/kernel";
import { kernelFixture } from "./kernel-fixture";

it("K01/K02 raw keys are independent per authenticated principal and command", async () => {
  const f = await kernelFixture();
  try {
    const buyerSession = randomUUID();
    await f.db.c.query('INSERT INTO "Session" VALUES ($1,$2,\'buyer-token\',now()+interval \'1 hour\',NULL)',[buyerSession,f.ids.buyer]);
    const buyer = { ...f.definition,identity:{kind:"USER" as const,user_id:f.ids.buyer,session_id:buyerSession},
      discover:async () => ({kind:"OWNER" as const,owner:f.ids.buyer,variant:f.ids.variant,listing_ids:[],reservation_ids:[],lot_ids:[]}) };
    // Fixture writes its own scoped audit/outbox, not a product reservation service.
    const a = await executeGuarded(f.client,f.definition,"shared-raw",{value:0});
    const b = await executeGuarded(f.client,buyer,"shared-raw",{value:0});
    const c = await executeGuarded(f.client,{...f.definition,command:"OtherFixture.v1"},"shared-raw",{value:0});
    expect(new Set([a.receipt_id,b.receipt_id,c.receipt_id]).size).toBe(3);
    expect((await f.db.c.query('SELECT count(DISTINCT principal_id)::int n FROM "MutationReceipt" WHERE client_key=\'shared-raw\'')).rows[0].n).toBe(2);
  } finally { await f.close(); }
});
it.each(["revoked","expired","wrong-user","object-denied"])("K09 current %s authorization precedes receipt recovery", async (kind) => {
  const f = await kernelFixture();
  try {
    await executeGuarded(f.client,f.definition,"auth",{value:0});
    let definition = f.definition;
    if (kind === "revoked") await f.db.c.query('UPDATE "Session" SET revoked_at=now()');
    if (kind === "expired") await f.db.c.query('UPDATE "Session" SET expires_at=now()-interval \'1 second\'');
    if (kind === "wrong-user") definition = {...definition,identity:{...definition.identity,user_id:f.ids.buyer}};
    if (kind === "object-denied") definition = {...definition,authorize:async () => {throw new Error("FORBIDDEN");}};
    await expect(executeGuarded(f.client,definition,"auth",{value:0})).rejects.toThrow("FORBIDDEN");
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
