import { expect,test,vi } from 'vitest';
vi.mock('server-only',()=>({}));
import { executeGuarded } from '../../../src/server/transactions/kernel';
import { runtimeFixture } from './runtime-fixture';
import { completeDefinition } from './completion-definition';
import { prismaQuery,saveScopeDenials,scopeDenial,type ScopeDenial } from './scope-denial';

test('worker COMPLETE reached checkpoint UPDATE commits atomically with terminal bundle and fresh sealed receipt',async()=>{
  const f=await runtimeFixture();try {
    const claim=(await f.a.query('SELECT * FROM claim_job_v1($1,$2,60)',['auto-transfer',f.ids.reservation])).rows[0];
    const base=completeDefinition(f);
    const d={...base,command:'AutoFixture.v1',identity:{kind:'WORKER' as const,service_name:'auto-transfer.v1' as const,job:{id:claim.job_id,run_id:claim.run_id,fence:claim.fence},checkCapability:async()=>{}},mutate:async(tx:Parameters<typeof base.mutate>[0],id:string)=>{
      const result=await base.mutate(tx,id);
      expect(await tx.$executeRawUnsafe(`UPDATE "WorkerJob" SET cursor='done',accepted_count=accepted_count+1 WHERE id=$1::uuid`,claim.job_id)).toBe(1);
      return result;
    }};
    const accepted=await executeGuarded(f.runtime,d,'checkpoint',{value:0});
    expect((await f.a.query('SELECT cursor,accepted_count FROM "WorkerJob" WHERE id=$1',[claim.job_id])).rows).toEqual([{cursor:'done',accepted_count:1}]);
    expect((await executeGuarded(f.runtime,d,'checkpoint',{value:0})).receipt_id).toBe(accepted.receipt_id);
    for(const table of ['Transfer','SaleAllocation','LedgerEntry'])expect((await f.a.query(`SELECT count(*)::int n FROM "${table}"`)).rows[0].n).toBe(1);
  }finally{await f.close();}
});

test('worker COMPLETE checkpoint denies a real foreign job row while current held job checkpoint seals',async()=>{
  const f=await runtimeFixture(),evidence:ScopeDenial[]=[];try {
    await f.db.c.query(`INSERT INTO "${f.db.schema}_jobs".capability VALUES($1,'auto-transfer.v1','auto-transfer','second-fixture-partition')`,[f.role]);
    const foreign=(await f.b.query('SELECT * FROM claim_job_v1($1,$2,60)',['auto-transfer','second-fixture-partition'])).rows[0];
    const claim=(await f.a.query('SELECT * FROM claim_job_v1($1,$2,60)',['auto-transfer',f.ids.reservation])).rows[0],base=completeDefinition(f);
    const d={...base,command:'AutoFixture.v1',identity:{kind:'WORKER' as const,service_name:'auto-transfer.v1' as const,job:{id:claim.job_id,run_id:claim.run_id,fence:claim.fence},checkCapability:async()=>{}},mutate:async(tx:Parameters<typeof base.mutate>[0],id:string)=>{
      expect((await tx.$queryRawUnsafe<{n:number}[]>('SELECT count(*)::int n FROM "WorkerJob" WHERE id=$1::uuid',foreign.job_id))[0]!.n).toBe(1);
      evidence.push(await scopeDenial(prismaQuery(tx),'COMPLETE','WorkerJob','UPDATE','OLD foreign existing authorized partition','UPDATE "WorkerJob" SET cursor=\'wrong\',accepted_count=accepted_count+1 WHERE id=$1::uuid',[foreign.job_id],'job admission denied'));
      const result=await base.mutate(tx,id);expect(await tx.$executeRawUnsafe('UPDATE "WorkerJob" SET cursor=\'done\',accepted_count=accepted_count+1 WHERE id=$1::uuid',claim.job_id)).toBe(1);return result;
    }};
    await executeGuarded(f.runtime,d,'checkpoint-scope',{value:0});
    expect((await f.a.query('SELECT cursor,accepted_count FROM "WorkerJob" WHERE id=$1',[foreign.job_id])).rows).toEqual([{cursor:null,accepted_count:0}]);
    await saveScopeDenials(f.db.schema,evidence);
  }finally{await f.close();}
});
