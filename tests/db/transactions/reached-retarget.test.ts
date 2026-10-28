import { randomUUID } from 'node:crypto';
import { mkdir,writeFile } from 'node:fs/promises';
import { expect,test,vi } from 'vitest';
vi.mock('server-only',()=>({}));
import { executeGuarded } from '../../../src/server/transactions/kernel';
import type { Tx } from '../../../src/server/transactions/locks';
import { runtimeFixture } from './runtime-fixture';
import { completeDefinition } from './completion-definition';

type Denial={table:string;operation:string;axis:string;candidate_rows:number;sqlstate:string};
async function denied(tx:Tx,table:string,operation:string,axis:string,sql:string,args:unknown[],message:string) {
  await tx.$executeRawUnsafe('SAVEPOINT invalid');
  let error:unknown;
  try{await tx.$executeRawUnsafe(sql,...args);}catch(e){error=e;}
  await tx.$executeRawUnsafe('ROLLBACK TO invalid');
  const e=error as {message?:string;meta?:{code?:string;driverAdapterError?:{cause?:{originalCode?:string}}}}|undefined;
  const code=e?.meta?.code??e?.meta?.driverAdapterError?.cause?.originalCode;
  expect(code).toBe('42501');expect(e?.message).toContain(message);
  return {table,operation,axis,candidate_rows:1,sqlstate:code!};
}

test('COMPLETE actual row OLD/NEW and parent retarget denials precede FK/unique checks and still allow canonical sealed bundle',async()=>{
  const f=await runtimeFixture();const evidence:Denial[]=[];
  try {
    const d=completeDefinition(f);
    const project=async(tx:Tx)=>{
      const [buyerLot]=await tx.$queryRawUnsafe<{id:string}[]>('SELECT id FROM "Lot" WHERE source_tx_id IS NOT NULL');expect(buyerLot).toBeDefined();
      const clones:[string,string,Record<string,unknown>][]=[
        ['Lot','NEW owner',{id:randomUUID(),user_id:f.ids.seller}],
        ['Transfer','NEW identity',{id:randomUUID()}],
        ['Transfer','parent/from User',{from_user_id:f.ids.buyer}],
        ['SaleAllocation','parent/lot',{id:randomUUID(),lot_id:buyerLot!.id}],
        ['LedgerEntry','parent/User',{id:randomUUID(),user_id:f.ids.buyer}],
        ['MutationReceipt','copied current receipt/freshness',{id:randomUUID()}],
        ['Outbox','parent/effect',{id:randomUUID(),effect_id:f.ids.listing}],
      ];
      for(const [table,axis,changes] of clones) {
        const where=table==='Lot'?'source_tx_id IS NOT NULL':table==='MutationReceipt'?`command='CompleteFixture.v1'`:'TRUE';
        const [count]=await tx.$queryRawUnsafe<{n:number}[]>(`SELECT count(*)::int n FROM "${table}" WHERE ${where}`);expect(count!.n).toBe(1);
        evidence.push(await denied(tx,table,'INSERT',axis,`INSERT INTO "${table}" SELECT (jsonb_populate_record(NULL::"${table}",to_jsonb(t)||$1::jsonb)).* FROM "${table}" t WHERE ${where}`,[JSON.stringify(changes)],'mutation scope denied'));
      }
      for(const [table,axis,sql,args] of [
        ['Reservation','OLD admitted target/NEW buyer','UPDATE "Reservation" SET buyer_id=$1::uuid WHERE id=$2::uuid',[f.ids.seller,f.ids.reservation]],
        ['Reservation','NEW identity','UPDATE "Reservation" SET id=$1::uuid WHERE id=$2::uuid',[randomUUID(),f.ids.reservation]],
        ['Lot','OLD locked seller lot/NEW owner','UPDATE "Lot" SET user_id=$1::uuid WHERE id=$2::uuid',[f.ids.buyer,f.ids.lot]],
        ['StockVersion','OLD locked stock/NEW owner','UPDATE "StockVersion" SET user_id=$1::uuid WHERE user_id=$2::uuid AND variant_id=$3::uuid',[f.ids.buyer,f.ids.seller,f.ids.variant]],
      ] as [string,string,string,unknown[]][])evidence.push(await denied(tx,table,'UPDATE',axis,sql,args,'mutation scope denied'));
      return {status:'COMPLETED'};
    };
    await executeGuarded(f.runtime,{...d,project},'retarget',{value:1});
    expect(evidence.length).toBe(11);
    for(const table of ['Transfer','SaleAllocation','LedgerEntry'])expect((await f.a.query(`SELECT count(*)::int n FROM "${table}"`)).rows[0].n).toBe(1);
    await mkdir('.verification/reached-denials',{recursive:true});await writeFile(`.verification/reached-denials/${f.db.schema}.json`,JSON.stringify({case_id:'COMPLETE actual row OLD/NEW and parent retarget denials precede FK/unique checks and still allow canonical sealed bundle',recipe:'COMPLETE',evidence},null,2)+'\n');
  }finally{await f.close();}
});

test('LISTING real OLD row and NEW existing foreign User deny identity/parent retarget while canonical update seals',async()=>{
  const f=await runtimeFixture();const evidence:Denial[]=[];
  try {
    const foreign=randomUUID();
    await f.db.c.query('ALTER TABLE "Listing" DISABLE TRIGGER guard_admit');
    await f.db.c.query(`INSERT INTO "Listing"(id,seller_id,variant_id,condition,quantity,unit_price_cents,status) VALUES ($1,$2,$3,'NM',0,150,'ACTIVE')`,[foreign,f.ids.buyer,f.ids.variant]);
    await f.db.c.query('ALTER TABLE "Listing" ENABLE TRIGGER guard_admit');
    expect((await f.a.query('SELECT count(*)::int n FROM "Listing" WHERE id=$1',[foreign])).rows[0].n).toBe(1);
    const d={...f.definition,command:'OfferFixture.v1',mutate:async(tx:Tx)=>{
      for(const [axis,sql,args] of [
        ['NEW owner','UPDATE "Listing" SET seller_id=$1::uuid WHERE id=$2::uuid',[f.ids.buyer,f.ids.listing]],
        ['NEW identity','UPDATE "Listing" SET id=$1::uuid WHERE id=$2::uuid',[randomUUID(),f.ids.listing]],
        ['OLD foreign row','UPDATE "Listing" SET quantity=quantity WHERE id=$1::uuid',[foreign]],
      ] as [string,string,unknown[]][]) {
        evidence.push(await denied(tx,'Listing','UPDATE',axis,sql,args,'mutation scope denied'));
      }
      expect(await tx.$executeRawUnsafe('UPDATE "Listing" SET quantity=1,version=version+1 WHERE id=$1::uuid',f.ids.listing)).toBe(1);
      expect(await tx.$executeRawUnsafe('UPDATE "StockVersion" SET version=version+1 WHERE user_id=$1::uuid AND variant_id=$2::uuid',f.ids.seller,f.ids.variant)).toBe(1);
      return {resource_kind:'Listing',resource_id:f.ids.listing,result_version:1,outcome:'ACCEPTED'};
    },project:async()=>({updated:true})};
    await executeGuarded(f.runtime,d,'retarget',{value:1});expect(evidence.length).toBe(3);
    await mkdir('.verification/reached-denials',{recursive:true});await writeFile(`.verification/reached-denials/${f.db.schema}.json`,JSON.stringify({case_id:'LISTING real OLD row and NEW existing foreign User deny identity/parent retarget while canonical update seals',recipe:'LISTING',evidence},null,2)+'\n');
  }finally{await f.close();}
});
