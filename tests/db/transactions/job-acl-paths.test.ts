import { randomUUID } from 'node:crypto';
import { expect,it,vi } from 'vitest';
vi.mock('server-only',()=>({}));
import { runtimeFixture } from './runtime-fixture';
import { provisionJobOwner } from '../../../prisma/provision-job-owner';

it('private jobs inventory rejects EXECUTE before schema USAGE and through inherited group membership, while preserving exact wrapper grants',async()=>{
 const f=await runtimeFixture();const group=`probe_${randomUUID().replaceAll('-','')}`;
 const helper=`"${f.db.schema}_jobs".lease_v1(text,text,text,uuid,bigint,integer)`;
 let created=false;
 try {
  // Undrifted exact wrapper grants are intentional and remain accepted.
  await provisionJobOwner(f.db.c,f.db.schema,f.jobOwner,f.guard);
  await f.db.c.query(`GRANT EXECUTE ON FUNCTION ${helper} TO "${f.role}"`);
  expect((await f.db.c.query('SELECT has_schema_privilege($1,$2,\'USAGE\') p',[f.role,`${f.db.schema}_jobs`])).rows[0].p).toBe(false);
  await expect(provisionJobOwner(f.db.c,f.db.schema,f.jobOwner,f.guard)).rejects.toThrow('JOB_FUNCTION_DRIFT');
  await f.db.c.query(`REVOKE EXECUTE ON FUNCTION ${helper} FROM "${f.role}"`);
  await f.db.c.query(`CREATE ROLE "${group}" NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`);created=true;
  await f.db.c.query(`GRANT USAGE ON SCHEMA "${f.db.schema}_jobs" TO "${group}"`);
  await f.db.c.query(`GRANT EXECUTE ON FUNCTION ${helper} TO "${group}"`);
  await f.db.c.query(`GRANT "${group}" TO "${f.role}" WITH INHERIT TRUE, SET TRUE`);
  expect((await f.db.c.query('SELECT has_schema_privilege($1,$2,\'USAGE\') u,has_function_privilege($1,$3,\'EXECUTE\') e',[f.role,`${f.db.schema}_jobs`,helper])).rows).toEqual([{u:true,e:true}]);
  await expect(provisionJobOwner(f.db.c,f.db.schema,f.jobOwner,f.guard)).rejects.toThrow('JOB_FUNCTION_DRIFT');
  // Throwing does not repair the committed inherited grant either.
  expect((await f.db.c.query('SELECT has_function_privilege($1,$2,\'EXECUTE\') p',[f.role,helper])).rows[0].p).toBe(true);
  await f.db.c.query(`REVOKE EXECUTE ON FUNCTION ${helper} FROM "${group}"`);
  await provisionJobOwner(f.db.c,f.db.schema,f.jobOwner,f.guard);
  await expect(f.a.query(`SELECT * FROM "${f.db.schema}_jobs".lease_v1('CLAIM','auto-transfer',$1,NULL,NULL,60)`,[f.ids.reservation])).rejects.toMatchObject({code:'42501'});
  expect((await f.a.query('SELECT * FROM claim_job_v1($1,$2,60)',['auto-transfer',f.ids.reservation])).rows[0].fence).toBe('1');
 }finally {
  if(created){await f.db.c.query(`REVOKE "${group}" FROM "${f.role}"`);await f.db.c.query(`DROP OWNED BY "${group}"`);await f.db.c.query(`DROP ROLE "${group}"`);}
  await f.close();
 }
});
