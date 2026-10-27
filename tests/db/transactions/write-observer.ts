import { mkdir,writeFile } from 'node:fs/promises';
import { expect } from 'vitest';
import type pg from 'pg';

// Test-only passive AFTER-row observation, installed AFTER drift-checked owner
// provisioning. It grants no runtime rights, changes no gate or recipe, and
// cannot admit a write. Rolled-back DML observations roll back with the effect.
export async function observeCommittedWrites(c:pg.Client,schema:string) {
  const trace=`${schema}_trace`;
  const caseId=expect.getState().currentTestName ?? 'UNATTRIBUTED';
  // Do not perturb the existing one-second lease/expiry acceptance clocks with
  // extra row/WAL work. These tests still execute every original assertion;
  // they explicitly contribute NO passive write coverage. Other normal worker
  // and subject positive cases supply their committed-row observations.
  if(/expir/i.test(caseId))return async()=>{
    await mkdir('.verification/executed-writes',{recursive:true});
    await writeFile(`.verification/executed-writes/${schema}.json`,JSON.stringify({case_id:caseId,events:[],observation:'NO_PASSIVE_OBSERVER_FOR_EXISTING_EXPIRY_CLOCK; original test and assertions unchanged'},null,2)+'\n');
  };
  await c.query('BEGIN');
  await c.query(`CREATE SCHEMA "${trace}"`);
  await c.query(`CREATE TABLE "${trace}".event(xid xid8,relation_name text,operation text,recipe text,phase text)`);
  await c.query(`CREATE FUNCTION "${trace}".observe() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $body$
  BEGIN
    INSERT INTO "${trace}".event SELECT pg_catalog.pg_current_xact_id(),TG_TABLE_NAME,TG_OP,recipe,phase FROM "${schema}_guard".context WHERE xid=pg_catalog.pg_current_xact_id() AND backend=pg_catalog.pg_backend_pid() AND login=session_user;
    RETURN NULL;
  END $body$`);
  await c.query(`REVOKE ALL ON FUNCTION "${trace}".observe() FROM PUBLIC`);
  const tables=(await c.query<{relname:string}>(`SELECT cl.relname FROM pg_class cl JOIN pg_namespace n ON n.oid=cl.relnamespace WHERE n.nspname=$1 AND cl.relkind='r' ORDER BY cl.relname`,[schema])).rows;
  for(const {relname} of tables)await c.query(`CREATE TRIGGER zz_test_observe AFTER INSERT OR UPDATE OR DELETE ON "${schema}"."${relname}" FOR EACH ROW EXECUTE FUNCTION "${trace}".observe()`);
  await c.query('COMMIT');
  return async()=>{
    const events=(await c.query(`SELECT e.relation_name,e.operation,e.recipe,e.phase,c.phase final_phase,count(*)::int reached_rows,
      c.fresh_receipt IS NOT NULL fresh_receipt,
      EXISTS(SELECT 1 FROM "${schema}"."MutationReceipt" r WHERE r.id=c.fresh_receipt) receipt_committed,
      EXISTS(SELECT 1 FROM "${schema}"."Outbox" o WHERE o.id=c.fresh_receipt) outbox_committed
      FROM "${trace}".event e JOIN "${schema}_guard".context c ON c.xid=e.xid
      GROUP BY 1,2,3,4,5,7,8,9 ORDER BY 1,2,3,4,5`)).rows;
    const permissions=(await c.query(`SELECT * FROM "${schema}_guard".permission ORDER BY 1,2,3`)).rows;
    const objects=(await c.query(`SELECT cl.relname,cl.relkind::text FROM pg_class cl JOIN pg_namespace n ON n.oid=cl.relnamespace WHERE n.nspname=$1 AND cl.relkind IN ('r','p','v','m','f') ORDER BY 1`,[schema])).rows;
    await mkdir('.verification/executed-writes',{recursive:true});
    await writeFile(`.verification/executed-writes/${schema}.json`,JSON.stringify({case_id:caseId,role_class:'restricted LOGIN',observation:'transactional passive AFTER-row; committed final context readback, not catalog-as-execution',events,permissions,objects},null,2)+'\n');
    await c.query(`DROP SCHEMA "${trace}" CASCADE`);
  };
}
