import { expect, it } from "vitest";
import { database } from "../schema/fixtures";

it("installs closed transaction admission with no PUBLIC entry or private-state authority", async () => {
  const db = await database();
  try {
    const functions = (await db.c.query(`SELECT p.proname name, p.provolatile volatility,
      EXISTS(SELECT 1 FROM pg_catalog.aclexplode(coalesce(p.proacl,pg_catalog.acldefault('f',p.proowner))) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE') public_exec
      FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
      WHERE n.nspname=$1 AND p.proname IN ('enter_auth_v1','prepare_write_v1','seal_write_v1','finish_recovery_v1') ORDER BY 1`, [db.schema])).rows;
    expect(functions).toEqual(["enter_auth_v1", "finish_recovery_v1", "prepare_write_v1", "seal_write_v1"].map((name) => ({ name, volatility: "v", public_exec: false })));
    expect((await db.c.query("SELECT to_regnamespace($1) IS NOT NULL installed", [`${db.schema}_guard`])).rows[0].installed).toBe(true);
  } finally { await db.close(); }
});
