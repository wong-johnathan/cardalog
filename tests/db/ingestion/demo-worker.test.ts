import { expect,it,vi } from 'vitest';
vi.mock('server-only',()=>({}));
import { ingestionFixture } from './fixture';
import { demoPartitions } from '../../../src/worker/demo';
import { runDemoPartition } from '../../../src/worker/demo-scheduler';
import { CatalogueReader } from '../../../src/server/catalogue/service';

it('four-game demo applies through restricted worker fences and reads game-separated cards, finishes, and missing prices',async()=>{
  // The reusable fixture claims one initial partition. Claim GA (legacy and
  // not selected by the four-game demo) to test all four fresh demo claims.
  const f=await ingestionFixture('SYNTHETIC:v1:GA');
  try {
    const plans=demoPartitions('four-games');
    for(const plan of plans) expect(await runDemoPartition(f.c,plan)).toBe('COMMITTED');
    const jobs=(await f.c.query('SELECT source,cursor,accepted_count,quarantine_count FROM "WorkerJob" WHERE cursor IS NOT NULL ORDER BY source')).rows;
    expect(jobs).toEqual([...plans].sort((a,b)=>a.partition.localeCompare(b.partition)).map(plan=>({
      source:plan.partition,cursor:plan.pages.at(-1)!.cursor,
      accepted_count:plan.pages.reduce((sum,page)=>sum+page.rows.length,0),
      quarantine_count:0,
    })));
    const ids=(await f.c.query(`SELECT game_code,source_id,target_id FROM "SourceIdentity" WHERE source_id='poc-four-demo-variant-NORMAL' ORDER BY game_code`)).rows;
    expect(ids).toHaveLength(4);
    expect(new Set(ids.map(row=>row.target_id)).size).toBe(4);
    const all=(await f.c.query('SELECT count(*)::int n FROM "Variant"')).rows[0];
    expect(all.n).toBe(9);
    const prices=(await f.c.query('SELECT count(*)::int n,count(value_cents)::int quoted FROM "PricePoint"')).rows[0];
    expect(prices).toEqual({n:9,quoted:0});
    const receipts=(await f.c.query('SELECT count(*)::int n FROM "MutationReceipt"')).rows[0].n;
    expect(receipts).toBe(5); // legacy MTG and one new page per game
    for(const plan of plans) expect(await runDemoPartition(f.c,plan)).toBe('NO_CONTINUATION');
    expect((await f.c.query('SELECT count(*)::int n FROM "MutationReceipt"')).rows[0].n).toBe(receipts);
    const reader=new CatalogueReader(f.runtime,true);
    const views=await Promise.all(plans.map(async plan=> {
      const game=plan.pages[0]!.game;
      const view=await reader.browse({game, set:'POC-FOUR-DEMO'});
      expect(view.rows.map(row=>row.game)).toEqual([game,game]);
      expect(new Set(view.rows.map(row=>row.finish))).toEqual(new Set(['NORMAL','FOIL']));
      expect(view.total).toBe(2);
      const detail=await reader.detail(view.rows[0]!.id);
      expect(detail.reference).toBeNull();
      return view.rows;
    }));
    expect(new Set(views.flat().map(row=>row.id)).size).toBe(8);
    expect((await new CatalogueReader(f.runtime).browse()).mode).toBe('unavailable');
  } finally {await f.close();}
});
