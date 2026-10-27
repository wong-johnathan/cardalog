import { randomUUID } from 'node:crypto';
import { expect,test,vi } from 'vitest';
vi.mock('server-only',()=>({}));
import { executeGuarded } from '../../../src/server/transactions/kernel';
import type { Tx } from '../../../src/server/transactions/locks';
import { runtimeFixture } from './runtime-fixture';
import { denyClone,prismaQuery,saveScopeDenials,scopeDenial,type ScopeDenial } from './scope-denial';

for(const recipe of ['LISTING','ADJUSTMENT','OUTBOX'] as const)test(`${recipe} declared inserts and stock update deny foreign parent or identity before canonical seal`,async()=>{
  const f=await runtimeFixture({outboxOnly:recipe==='OUTBOX'}),evidence:ScopeDenial[]=[];
  try {
    const d={...f.definition,command:recipe==='LISTING'?'OfferFixture.v1':'Fixture.v1',mutate:async(tx:Tx,id:string)=>{
      if(recipe==='ADJUSTMENT')return f.definition.mutate(tx,id);
      if(recipe==='LISTING'){
        await tx.$executeRawUnsafe(`INSERT INTO "Listing"(id,seller_id,variant_id,condition,quantity,unit_price_cents,status) VALUES($1::uuid,$2::uuid,$3::uuid,'NM',1,150,'ACTIVE')`,id,f.ids.seller,f.ids.variant);
        await tx.$executeRawUnsafe('UPDATE "StockVersion" SET version=version+1 WHERE user_id=$1::uuid AND variant_id=$2::uuid',f.ids.seller,f.ids.variant);
        return {resource_kind:'Listing',resource_id:id,result_version:0,outcome:'ACCEPTED'};
      }
      await tx.$executeRawUnsafe(`INSERT INTO "Outbox" VALUES($1::uuid,'Fixture','{}','Fixture',$1::uuid,0,'PENDING',0)`,id);
      return {resource_kind:'Outbox',resource_id:id,result_version:1,outcome:'ACCEPTED'};
    },project:async(tx:Tx,accepted:{resource_id:string})=>{
      const q=prismaQuery(tx),id=accepted.resource_id;
      evidence.push(await denyClone(q,recipe,'MutationReceipt','id=$1::uuid',[id],{id:randomUUID()},'mutation scope denied'));
      if(recipe==='LISTING'){
        evidence.push(await denyClone(q,recipe,'Listing','id=$1::uuid',[id],{seller_id:f.ids.buyer},'mutation scope denied'));
        evidence.push(await scopeDenial(q,recipe,'StockVersion','UPDATE','OLD real seller stock / NEW existing buyer','UPDATE "StockVersion" SET user_id=$1::uuid WHERE user_id=$2::uuid AND variant_id=$3::uuid',[f.ids.buyer,f.ids.seller,f.ids.variant],'mutation scope denied'));
      }else{
        evidence.push(await denyClone(q,recipe,'Outbox','id=$1::uuid',[id],{effect_id:f.ids.reservation},'mutation scope denied'));
        if(recipe==='ADJUSTMENT')evidence.push(await denyClone(q,recipe,'StockAdjustment','id=$1::uuid',[id],{user_id:f.ids.buyer},'mutation scope denied'));
      }
      return {exists:true};
    }};
    await executeGuarded(f.runtime,d,'scope',{value:1});expect(evidence).toHaveLength(recipe==='OUTBOX'?2:3);
    await saveScopeDenials(f.db.schema,evidence);
  }finally{await f.close();}
});
