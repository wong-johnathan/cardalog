import {randomBytes,randomUUID} from 'node:crypto';
import pg from 'pg';
import {expect,test,vi} from 'vitest';
vi.mock('server-only',()=>({}));
import {runtimeFixture} from './runtime-fixture';

test('independent runtime LOGIN cannot borrow a live backend context, registry, or pool identity',async()=>{
  const f=await runtimeFixture(),role=`second_${randomUUID().replaceAll('-','')}`;
  const password=randomBytes(24).toString('hex');let second:pg.Client|undefined,created=false;
  try {
    await f.db.c.query(`CREATE ROLE "${role}" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS PASSWORD '${password}'`);created=true;
    // Only the exact public entry and prepare rights under test, not a copied
    // command registry, application DML or membership in the first runtime.
    await f.db.c.query(`GRANT USAGE ON SCHEMA "${f.db.schema}" TO "${role}"`);
    await f.db.c.query(`GRANT EXECUTE ON FUNCTION enter_auth_v1(text,uuid,uuid,uuid,uuid,text,text,uuid),prepare_write_v1() TO "${role}"`);
    const url=new URL(process.env.TEST_DATABASE_URL!);url.username=role;url.password=password;
    second=new pg.Client({connectionString:url.toString(),options:`-c search_path=${f.db.schema}`});await second.connect();
    await f.a.query('BEGIN');await f.a.query('SAVEPOINT entry_boundary');
    await f.a.query('SELECT enter_auth_v1($1,$2,$3,$2,$4,$5,$6,$7)',['Fixture.v1',f.ids.seller,f.session,f.ids.variant,'login-boundary','e'.repeat(64),randomUUID()]);
    const first=(await f.a.query('SELECT session_user::text login,pg_backend_pid() pid,pg_current_xact_id()::text xid')).rows[0];
    await second.query('BEGIN');
    const other=(await second.query('SELECT session_user::text login,pg_backend_pid() pid,pg_current_xact_id()::text xid')).rows[0];
    expect(other.login).toBe(role);expect(first.login).toBe(f.role);expect(other.pid).not.toBe(first.pid);expect(other.xid).not.toBe(first.xid);
    for(const [sql,args] of [
      ['SELECT prepare_write_v1()',[]],
      ['SELECT enter_auth_v1($1,$2,$3,$2,$4,$5,$6,$7)',['Fixture.v1',f.ids.seller,f.session,f.ids.variant,'login-boundary','e'.repeat(64),randomUUID()]],
      [`SET ROLE "${f.role}"`,[]],
    ] as [string,unknown[]][]){
      await second.query('SAVEPOINT no_borrow');await expect(second.query(sql,args)).rejects.toMatchObject({code:'42501'});await second.query('ROLLBACK TO no_borrow');
    }
    expect((await f.db.c.query(`SELECT login::text,backend FROM "${f.db.schema}_guard".context WHERE xid=$1::xid8`,[first.xid])).rows).toEqual([]); // Uncommitted context is not globally visible.
    await second.query('ROLLBACK');
    await f.a.query('ROLLBACK TO entry_boundary');
    await expect(f.a.query('SELECT prepare_write_v1()')).rejects.toMatchObject({code:'42501'});
    await f.a.query('ROLLBACK');
    expect((await f.db.c.query(`SELECT count(*)::int n FROM "${f.db.schema}_guard".context`)).rows[0].n).toBe(0);
  }finally{
    if(second){await second.query('ROLLBACK');await second.end();}
    await f.a.query('ROLLBACK');
    if(created){await f.db.c.query(`DROP OWNED BY "${role}"`);await f.db.c.query(`DROP ROLE "${role}"`);}
    await f.close();
  }
});
