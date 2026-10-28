import { expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { executeGuarded, UnknownCommit } from "../../../src/server/transactions/kernel";
import type { Tx } from "../../../src/server/transactions/locks";
import { runtimeFixture } from "./runtime-fixture";
import { commitAckProxy } from "./commit-proxy";

for(const unavailable of [false,true]) it(`real sealed listing COMMIT ACK loss reconciles once; primary unavailable=${unavailable}`,async()=>{
  const proxy=await commitAckProxy(process.env.TEST_DATABASE_URL!);
  const f=await runtimeFixture({connectionString:proxy.url});
  try {
    let effects=0;
    const definition={...f.definition,command:"OfferFixture.v1",mutate:async(tx:Tx,id:string)=>{
      effects++;
      await tx.$executeRawUnsafe('INSERT INTO "Listing"(id,seller_id,variant_id,condition,quantity,unit_price_cents,status) VALUES ($1::uuid,$2::uuid,$3::uuid,\'NM\',1,150,\'ACTIVE\')',id,f.ids.seller,f.ids.variant);
      await tx.$executeRawUnsafe('UPDATE "StockVersion" SET version=version+1 WHERE user_id=$1::uuid AND variant_id=$2::uuid',f.ids.seller,f.ids.variant);
      proxy.arm(unavailable);
      return {resource_kind:"Listing",resource_id:id,result_version:0,outcome:"ACCEPTED"};
    },project:async(tx:Tx,accepted:{resource_id:string})=>{
      const rows=await tx.$queryRawUnsafe<{quantity:number}[]>('SELECT quantity FROM "Listing" WHERE id=$1::uuid',accepted.resource_id);
      if(rows.length!==1) throw new Error("business reconciliation failed");
      return rows[0]!;
    }};
    let receipt:string;
    if(unavailable){
      await expect(executeGuarded(f.runtime,definition,"guarded-lost-ack",{value:0})).rejects.toBeInstanceOf(UnknownCommit);
      receipt=(await f.db.c.query('SELECT id FROM "MutationReceipt" WHERE command=\'OfferFixture.v1\'')).rows[0].id;
      proxy.restore();
    }else receipt=(await executeGuarded(f.runtime,definition,"guarded-lost-ack",{value:0})).receipt_id;
    expect(proxy.dropped()).toBe(1);
    const expired={...definition,validateNew:async()=>{throw new Error("PREVIEW_STALE");}};
    expect((await executeGuarded(f.runtime,expired,"guarded-lost-ack",{value:0})).receipt_id).toBe(receipt);
    expect(effects).toBe(1);
    expect((await f.db.c.query('SELECT sum(quantity)::int offered FROM "Listing"')).rows[0].offered).toBe(1);
    expect((await f.db.c.query('SELECT version FROM "StockVersion" WHERE user_id=$1 AND variant_id=$2',[f.ids.seller,f.ids.variant])).rows[0].version).toBe(1);
    expect((await f.db.c.query('SELECT count(*)::int n FROM "MutationReceipt" WHERE command=\'OfferFixture.v1\'')).rows[0].n).toBe(1);
    expect((await f.db.c.query(`SELECT count(*)::int n FROM "${f.db.schema}_guard".context WHERE phase='SEALED'`)).rows[0].n).toBe(1);
  }finally{await f.close();await proxy.close();}
});
