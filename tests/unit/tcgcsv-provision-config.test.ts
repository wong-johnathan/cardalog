import { describe,expect,it } from 'vitest';
import { readFile,mkdtemp,rm,stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join,resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { parse } from 'yaml';
import { parseTcgcsvConfig,tcgcsvGames } from '../../ops/poc/tcgcsv-config.mjs';

describe('private TCGCSV approval configuration',()=>{
  it('is disabled by default; approved subsets are exact and distinct',()=>{
    expect(parseTcgcsvConfig({})).toEqual({games:[],approvalRef:''});
    expect(parseTcgcsvConfig({
      TCGCSV_ENABLED_GAMES:'MTG,RIFTBOUND',
      TCGCSV_APPROVAL_REFERENCE:'Private permission note 2026-12-02',
      POC_DEMO_CATALOGUE:'false',
    })).toEqual({games:['MTG','RIFTBOUND'],approvalRef:'Private permission note 2026-12-02'});
    for(const value of ['ALL','MTG,MTG','GA','MTG, POKEMON','mtg','MTG,',' MTG']) {
      expect(()=>parseTcgcsvConfig({TCGCSV_ENABLED_GAMES:value,TCGCSV_APPROVAL_REFERENCE:'note'})).toThrow('INVALID_TCGCSV_ENABLED_GAMES');
    }
  });
  it('refuses missing evidence, dotenv metacharacters and mixed demo mode',()=>{
    expect(()=>parseTcgcsvConfig({TCGCSV_ENABLED_GAMES:'MTG'})).toThrow('TCGCSV_APPROVAL_REFERENCE_REQUIRED');
    for(const ref of [' ','note\nPOC_DEMO_CATALOGUE=true','a$INVENTORY_PREVIEW_KEY','a#comment','a"','a\\b','a'.repeat(401)]) {
      expect(()=>parseTcgcsvConfig({TCGCSV_ENABLED_GAMES:'MTG',TCGCSV_APPROVAL_REFERENCE:ref})).toThrow('INVALID_TCGCSV_APPROVAL_REFERENCE');
    }
    for(const mode of ['true','four-games']) {
      expect(()=>parseTcgcsvConfig({TCGCSV_ENABLED_GAMES:'MTG',TCGCSV_APPROVAL_REFERENCE:'note',POC_DEMO_CATALOGUE:mode})).toThrow('TCGCSV_AND_DEMO_MODES_MUTUALLY_EXCLUSIVE');
    }
  });
  it('setup generates an explicit four-game configuration without exposing the reference or replacing secrets',async()=>{
    const dir=await mkdtemp(join(tmpdir(),'cardalog-tcgcsv-setup-'));
    const script=resolve('scripts/poc/setup.mjs');
    const ref='Private permission note ABC-123 2026-12-02';
    try{
      expect(spawnSync(process.execPath,[script,'--tcgcsv'],{cwd:dir,encoding:'utf8'}).status).not.toBe(0);
      expect(spawnSync(process.execPath,[script,'--tcgcsv','--approval-ref',''],{cwd:dir,encoding:'utf8'}).status).not.toBe(0);
      await expect(stat(join(dir,'.env'))).rejects.toMatchObject({code:'ENOENT'});
      const result=spawnSync(process.execPath,[script,'--tcgcsv','--approval-ref',ref],{cwd:dir,encoding:'utf8'});
      expect(result.status).toBe(0);
      expect(result.stdout).not.toContain(ref);
      const env=await readFile(join(dir,'.env'),'utf8');
      expect(env).toContain('POC_DEMO_CATALOGUE=false\n');
      expect(env).toContain(`TCGCSV_ENABLED_GAMES=${tcgcsvGames.join(',')}\n`);
      expect(env).toContain(`TCGCSV_APPROVAL_REFERENCE=${ref}\n`);
      expect((await stat(join(dir,'.env'))).mode&0o777).toBe(0o600);
      expect(spawnSync(process.execPath,[script,'--tcgcsv','--approval-ref','New note'],{cwd:dir,encoding:'utf8'}).status).not.toBe(0);
      expect(await readFile(join(dir,'.env'),'utf8')).toBe(env);
    }finally{await rm(dir,{recursive:true,force:true});}
  });
  it('only admin init receives evidence and selected game identifiers',async()=>{
    const compose=parse(await readFile('docker-compose.yml','utf8'),{merge:true}) as {services:Record<string,{environment?:Record<string,unknown>}>};
    expect(compose.services.init!.environment).toMatchObject({
      TCGCSV_ENABLED_GAMES:'${TCGCSV_ENABLED_GAMES:-}',
      TCGCSV_APPROVAL_REFERENCE:'${TCGCSV_APPROVAL_REFERENCE:-}',
    });
    for(const [name,service] of Object.entries(compose.services)){
      if(name==='init')continue;
      expect(service.environment??{}).not.toHaveProperty('TCGCSV_ENABLED_GAMES');
      expect(service.environment??{}).not.toHaveProperty('TCGCSV_APPROVAL_REFERENCE');
    }
  });
});
