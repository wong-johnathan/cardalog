import { expect,it,vi } from 'vitest';
import { mkdtemp,readFile,rm,stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join,resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
vi.mock('server-only',()=>({}));
import { FixturePageSchema,productionAdapter } from '../../../src/server/ingestion/adapter';
import { demoPage,demoPartitions,fixtureCatalogueEnabled } from '../../../src/worker/demo';
import { runDemoPartition } from '../../../src/worker/demo-scheduler';

it('four-game opt-in keeps immutable MTG page and safe, independent authored partitions',()=>{
  expect(demoPartitions(undefined)).toEqual([]);
  expect(demoPartitions('false')).toEqual([]);
  expect(()=>demoPartitions('all')).toThrow('INVALID_POC_DEMO_CATALOGUE');
  const single=demoPartitions('true');
  expect(single).toEqual([{partition:'SYNTHETIC:v1:MTG',pages:[demoPage]}]);
  expect(demoPage).toMatchObject({game:'MTG',cursor:'poc-demo-v1',previous_cursor:null,rows:[{source_id:'poc-demo-variant',price_cents:null}]});
  const plans=demoPartitions('four-games');
  expect(plans.map(plan=>plan.partition)).toEqual(['MTG','POKEMON','RIFTBOUND','LORCANA'].map(game=>`SYNTHETIC:v1:${game}`));
  expect(plans[0]!.pages[0]).toBe(demoPage);
  const keys={MTG:['color','mana_value'],POKEMON:['element','stage'],RIFTBOUND:['domain','energy'],LORCANA:['ink','inkable'],GA:[]};
  for(const plan of plans) {
    let previous: string|null=null;
    for(const page of plan.pages) {
      expect(FixturePageSchema.parse(page)).toEqual(page);
      expect(plan.partition).toBe(`${page.source}:${page.game}`);
      expect(page.previous_cursor).toBe(previous);
      for(const row of page.rows) {
        expect(row.name).toContain('SYNTHETIC');
        expect(row.price_cents).toBeNull();
        expect(row.rights).toBe('AUTHORED_FIXTURE');
        expect(row).not.toHaveProperty('image_url');
      }
      previous=page.cursor;
    }
    const newPage=plan.pages.at(-1)!;
    expect(newPage.rows.map(row=>row.finish)).toEqual(['NORMAL','FOIL']);
    expect(new Set(newPage.rows.map(row=>row.source_printing_id)).size).toBe(1);
    expect(Object.keys(newPage.rows[0]!.attributes).sort()).toEqual(['rarity','type',...keys[newPage.game]].sort());
    // Identical opaque IDs across games may never coalesce a game partition.
    expect(newPage.rows[0]!.source_id).toBe('poc-four-demo-variant-NORMAL');
    expect(()=>productionAdapter(newPage.game)).toThrow('SOURCE_USE_NOT_CLEARED');
  }
  expect(fixtureCatalogueEnabled({})).toBe(false);
  expect(fixtureCatalogueEnabled({POC_DEMO_CATALOGUE:'false'})).toBe(false);
  expect(fixtureCatalogueEnabled({POC_DEMO_CATALOGUE:'live'})).toBe(false);
  expect(fixtureCatalogueEnabled({POC_DEMO_CATALOGUE:'true'})).toBe(true);
  expect(fixtureCatalogueEnabled({POC_DEMO_CATALOGUE:'four-games'})).toBe(true);
  expect(fixtureCatalogueEnabled({CATALOGUE_MODE:'fixture'})).toBe(true);
});

const proof={job_id:'00000000-0000-4000-8000-000000000001',run_id:'00000000-0000-4000-8000-000000000002',fence:'2'};
function fakeDb(row?: Record<string,unknown>) {
  return {query:vi.fn(async(sql:string,values?:unknown[])=>{
    void values;
    if(sql.includes('FROM "WorkerJob"')) return {rows:row?[row]:[]};
    if(sql.includes('claim_job_v1')||sql.includes('takeover_job_v1')) return {rows:[proof]};
    if(sql.includes('ingest_page_v1')) return {rows:[{result:{receipt_id:'accepted-fixture',synthetic:true}}]};
    throw new Error('unexpected query');
  })};
}

it('claims each partition and advances every authored page through its single fenced lease',async()=>{
  for(const plan of demoPartitions('four-games')) {
    const db=fakeDb();
    expect(await runDemoPartition(db,plan)).toBe('COMMITTED');
    expect(db.query.mock.calls[0]![1]).toEqual([plan.partition]);
    expect(db.query.mock.calls[1]![0]).toContain('claim_job_v1');
    expect(db.query.mock.calls[1]![1]).toEqual([plan.partition]);
    expect(db.query.mock.calls.slice(2).map(([,values])=>values)).toEqual(plan.pages.map(page=>[
      proof.job_id,proof.run_id,proof.fence,JSON.stringify(page),
    ]));
  }
});

it('upgrades existing MTG without rewinding its persisted receipt; restart and downgrade are idempotent',async()=>{
  const plan=demoPartitions('four-games')[0]!;
  for(const expired of [false,true]) {
    const db=fakeDb({status:'RUNNING',cursor:demoPage.cursor,expired});
    expect(await runDemoPartition(db,plan)).toBe(expired?'COMMITTED':'WAITING');
    if(expired) {
      expect(db.query.mock.calls[1]![0]).toContain('takeover_job_v1');
      expect(db.query.mock.calls[2]![1]).toEqual([proof.job_id,proof.run_id,proof.fence,JSON.stringify(plan.pages[1])]);
    } else expect(db.query).toHaveBeenCalledTimes(1);
  }
  for(const selected of [plan,demoPartitions('true')[0]!]) {
    const db=fakeDb({status:'RUNNING',cursor:plan.pages[1]!.cursor,expired:true});
    expect(await runDemoPartition(db,selected)).toBe('NO_CONTINUATION');
    expect(db.query).toHaveBeenCalledTimes(1);
  }
  const foreign=fakeDb({status:'RUNNING',cursor:'unknown-authored-checkpoint',expired:true});
  expect(await runDemoPartition(foreign,plan)).toBe('NO_CONTINUATION');
  expect(foreign.query).toHaveBeenCalledTimes(1);
});

it('generates opt-in config without printing or replacing existing secrets',async()=>{
  const script=resolve('scripts/poc/setup.mjs');
  const dirs:string[]=[];
  try {
    for(const [flags,mode] of [[[],'false'],[['--demo'],'true'],[['--demo-four-games'],'four-games']] as const) {
      const cwd=await mkdtemp(join(tmpdir(),'cardalog-demo-setup-'));dirs.push(cwd);
      const out=spawnSync(process.execPath,[script,...flags],{cwd,encoding:'utf8'});
      expect(out.status).toBe(0);
      const env=await readFile(join(cwd,'.env'),'utf8');
      expect(env).toContain(`POC_DEMO_CATALOGUE=${mode}\n`);
      expect((await stat(join(cwd,'.env'))).mode&0o777).toBe(0o600);
      for(const secret of env.match(/[0-9a-f]{64}/g)??[]) expect(out.stdout).not.toContain(secret);
      expect(spawnSync(process.execPath,[script,'--demo-four-games'],{cwd,encoding:'utf8'}).status).not.toBe(0);
      expect(await readFile(join(cwd,'.env'),'utf8')).toBe(env);
    }
    const cwd=await mkdtemp(join(tmpdir(),'cardalog-invalid-setup-'));dirs.push(cwd);
    expect(spawnSync(process.execPath,[script,'--demo','--demo-four-games'],{cwd,encoding:'utf8'}).status).not.toBe(0);
    await expect(stat(join(cwd,'.env'))).rejects.toMatchObject({code:'ENOENT'});
  } finally {await Promise.all(dirs.map(dir=>rm(dir,{recursive:true,force:true})));}
});
