import { mkdir,writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import type pg from 'pg';

// Read-only, test-side observation. No triggers, grants, lease renewal or
// private context writes. Synthetic subject identity only; no request payloads.
export async function subjectClock(c:pg.Client,subject:string,run:string,fence:string) {
 return (await c.query(`SELECT clock_timestamp()::text db_clock,now()::text transaction_clock,
 lease_until::text,extract(epoch FROM lease_until-clock_timestamp())::float8 gap_seconds,
 run_id,fence::text,phase,attempts,cursor,run_id=$2::uuid run_matches,fence=$3::bigint fence_matches,
 EXISTS(SELECT 1 FROM "User" WHERE id=$1 AND disabled_at IS NOT NULL) disabled_subject
 FROM "DeletionRecord" WHERE subject_id=$1`,[subject,run,fence])).rows[0];
}
export async function subjectEntryBody(c:pg.Client,schema:string) {
 const body=(await c.query(`SELECT p.prosrc FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
 WHERE n.nspname=$1 AND p.proname='enter_subject_domain_v1'`,[schema])).rows[0].prosrc as string;
 return {sha256:createHash('sha256').update(body).digest('hex'),lines:body.split('\n').map((text,line)=>({line:line+1,text}))};
}
export function subjectError(error:unknown) {
 const e=error as {code?:string;message?:string;detail?:string;hint?:string;where?:string};
 return {code:e.code,message:e.message,detail:e.detail??null,hint:e.hint??null,where:e.where??null};
}
export async function saveSubjectClock(schema:string,data:unknown) {
 await mkdir('.verification/subject-clocks',{recursive:true});
 await writeFile(`.verification/subject-clocks/${schema}.json`,JSON.stringify(data,null,2)+'\n');
 console.info('subject clock evidence',JSON.stringify(data));
}
