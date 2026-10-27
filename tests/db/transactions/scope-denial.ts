import { mkdir,writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import type { Tx } from '../../../src/server/transactions/locks';

type Query=(sql:string,args?:unknown[])=>Promise<{rows:Record<string,unknown>[]} >;
export type ScopeDenial={recipe:string;table:string;operation:string;axis:string;candidate_rows:number;sqlstate:string;message:string;changes:Record<string,unknown>};
export function prismaQuery(tx:Tx):Query {return async(sql,args=[])=>({rows:await tx.$queryRawUnsafe<Record<string,unknown>[]>(sql,...args)});}
export async function scopeDenial(query:Query,recipe:string,table:string,operation:string,axis:string,sql:string,args:unknown[],message:string,changes:Record<string,unknown>={}):Promise<ScopeDenial> {
  await query('SAVEPOINT scope_negative');let error:unknown;
  try{await query(sql,args);}catch(e){error=e;}
  await query('ROLLBACK TO scope_negative');
  const e=error as {code?:string;message?:string;meta?:{code?:string;driverAdapterError?:{cause?:{originalCode?:string}}}}|undefined;
  const code=e?.meta?.code??e?.meta?.driverAdapterError?.cause?.originalCode??e?.code;
  expect(code,`${recipe}/${table}/${operation}/${axis}`).toBe('42501');expect(e?.message).toContain(message);
  return {recipe,table,operation,axis,candidate_rows:1,sqlstate:code!,message,changes};
}
export async function denyClone(query:Query,recipe:string,table:string,where:string,args:unknown[],changes:Record<string,unknown>,message:string) {
  // Exact one real positive tuple, not INSERT SELECT over an empty relation.
  const count=(await query(`SELECT count(*)::int n FROM "${table}" WHERE ${where}`,args)).rows[0]!.n;
  expect(count,`${recipe}/${table} source tuple`).toBe(1);
  return scopeDenial(query,recipe,table,'INSERT','NEW identity/parent',`INSERT INTO "${table}" SELECT (jsonb_populate_record(NULL::"${table}",to_jsonb(t)||$${args.length+1}::jsonb)).* FROM "${table}" t WHERE ${where}`,[...args,JSON.stringify(changes)],message,changes);
}
export async function saveScopeDenials(schema:string,evidence:ScopeDenial[]) {
  await mkdir('.verification/reached-denials',{recursive:true});
  await writeFile(`.verification/reached-denials/${schema}-${randomUUID()}.json`,JSON.stringify({case_id:expect.getState().currentTestName,qualification:'exact nonempty tuple; specific immediate gate SQLSTATE/message, savepoint rollback; canonical positive in same case must seal',evidence},null,2)+'\n');
}
