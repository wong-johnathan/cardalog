import { mkdir,writeFile } from 'node:fs/promises';
import { expect,test } from 'vitest';
import { runtimeFixture } from './runtime-fixture';
import protectedObjects from '../../../prisma/protected-objects.json';

test('installed table I/U/D no-context outcomes distinguish ACL, reached gate and explicitly untested empty-row admission',async()=>{
  const f=await runtimeFixture();
  try {
    const evidence:Record<string,unknown>[]=[];
    // Populate the runtime-column-writable job path using its REAL admitted
    // claim API, commit JOB_SEALED, then start an unrelated no-context xid.
    await f.a.query('SELECT * FROM claim_job_v1($1,$2,60)',['auto-transfer',f.ids.reservation]);
    await f.a.query('BEGIN');
    for(const [table,object] of Object.entries(protectedObjects)) {
      if(object.kind!=='r')continue; // The sole non-table view is separately classified below.
      const populated=(await f.db.c.query(`SELECT count(*)::int n FROM "${table}"`)).rows[0].n as number;
      const column=object.columns[0];
      for(const operation of ['INSERT','UPDATE','DELETE'] as const) {
        await f.a.query('SAVEPOINT denied');
        const sql=operation==='INSERT'?`INSERT INTO "${table}" DEFAULT VALUES`:operation==='DELETE'?`DELETE FROM "${table}"`:`UPDATE "${table}" SET "${column}"="${column}"`;
        let error:unknown;
        let affected:number|null=null;
        try{affected=(await f.a.query(sql)).rowCount;}catch(e){error=e;}
        await f.a.query('ROLLBACK TO denied');
        if(!error){
          expect(operation).toBe('UPDATE');expect(populated).toBe(0);expect(affected).toBe(0);
          evidence.push({table,operation,column,classification:'NOT_TESTED_ROW_GATE_EMPTY_TARGET',seeded_rows:0,affected_rows:0,reached_row_gate:false,scope_coverage:false});
          continue;
        }
        expect(error).toMatchObject({code:'42501'});
        const message=(error as Error).message;
        const acl=message.startsWith('permission denied');
        if(!acl)expect(message).toMatch(/admission denied|principal.*denied/);
        // For UPDATE the only runtime-granted table-wide DML paths in this
        // fixture have real seed rows. Never call a zero-row UPDATE admission.
        if(!acl&&operation!=='INSERT')expect(populated).toBeGreaterThan(0);
        evidence.push({table,operation,column:operation==='UPDATE'?column:null,case_id:expect.getState().currentTestName,sqlstate:'42501',message,classification:acl?'ACL_STATEMENT_DENIAL_ROW_INDEPENDENT':'IMMEDIATE_NO_CONTEXT_GATE',seeded_rows:populated,reached_row_gate:!acl&&(operation==='INSERT'||populated>0),scope_coverage:false});
      }
    }
    await f.a.query('ROLLBACK');
    expect(evidence.length).toBe(Object.values(protectedObjects).filter(o=>o.kind==='r').length*3);
    const views=Object.entries(protectedObjects).filter(([,o])=>o.kind==='v').map(([name])=>name);
    expect(views).toEqual(['ReadableRetainedEvidence']);
    await expect(f.a.query('SELECT encrypted_payload FROM "ReadableRetainedEvidence"')).rejects.toMatchObject({code:'42501'});
    await mkdir('.verification',{recursive:true});await writeFile('.verification/closed-denials.json',JSON.stringify({evidence,views,limitation:'No-context table/op controls and exact current-role ACL denials only. Not READY recipe-specific scope/OLD+NEW coverage; UPDATE column explicitly recorded, no claim of all columns or aliases.'},null,2)+'\n');
  }finally{await f.a.query('ROLLBACK');await f.close();}
});
