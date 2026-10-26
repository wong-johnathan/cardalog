import type pg from "pg";

const q = (name: string) => `"${name.replaceAll('"', '""')}"`;
export const entrySignatures = [
  "enter_auth_v1(text,uuid,uuid,uuid,uuid,text,text,uuid)",
  "prepare_write_v1()", "seal_write_v1(uuid)", "finish_recovery_v1(uuid)",
] as const;
export const guardColumns = {
  User: ["id", "disabled_at"], Session: ["id", "user_id", "revoked_at", "expires_at"],
  MutationPrincipal: ["id", "kind", "user_id", "service_name"],
  MutationReceipt: ["id", "principal_id", "command", "client_key", "payload_hash", "resource_kind", "resource_id", "result_version", "outcome", "created_at"],
  StockVersion: ["user_id", "variant_id", "version"],
  Listing: ["id", "seller_id", "variant_id", "version"],
  Reservation: ["id", "seller_id", "variant_id"],
  Lot: ["id", "user_id", "variant_id", "acquired_at", "fifo_tie_id"],
  StockAdjustment: ["id", "user_id", "actor_id", "created_receipt_id"], Outbox: ["id"],
} as const;

// Migrator-only installation, no login/credential creation, command registration
// or runtime grants. Distinct preexisting NOLOGIN identity is mandatory. This is
// a local provisioning contract, not evidence of production cutover (B9).
export async function provisionGuardOwner(c: pg.Client, schema: string, owner: string) {
  if (c.getTransactionStatus() !== "I") throw new Error("PROVISION_REQUIRES_IDLE_CONNECTION");
  const priv = `${schema}_guard`;
  await c.query("BEGIN");
  try {
    const roles = await c.query<{ unsafe: boolean }>(`SELECT (rolcanlogin OR rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls
      OR EXISTS(SELECT 1 FROM pg_auth_members WHERE member=r.oid OR roleid=r.oid)
      OR EXISTS(SELECT 1 FROM pg_namespace n WHERE n.nspname<>$3 AND has_schema_privilege(r.oid,n.oid,'CREATE'))
      OR EXISTS(SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE p.proowner=r.oid AND n.nspname NOT IN ($2,$3))
      OR EXISTS(SELECT 1 FROM pg_namespace WHERE nspname=$2 AND nspowner=r.oid)) unsafe FROM pg_roles r WHERE rolname=$1`, [owner,schema,priv]);
    if (roles.rows.length !== 1 || roles.rows[0]!.unsafe) throw new Error("UNSAFE_GUARD_OWNER");
    const entries = await c.query<{ signature: string; safe: boolean }>(`SELECT p.proname||'('||pg_catalog.oidvectortypes(p.proargtypes)||')' signature,
      p.provolatile='v' AND p.prosecdef AND p.proconfig=ARRAY['search_path=pg_catalog']
      AND NOT EXISTS(SELECT 1 FROM aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE') safe
      FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname=$1 AND p.proname=ANY($2::text[])`, [schema,entrySignatures.map((s) => s.split("(")[0])]);
    const normalized = entries.rows.map((r) => r.signature.replaceAll(" ", "")).sort();
    if (entries.rows.some((r) => !r.safe) || JSON.stringify(normalized)!==JSON.stringify([...entrySignatures].sort())) throw new Error("GUARD_FUNCTION_DRIFT");
    const privateFunctions = await c.query<{ name:string; safe:boolean }>(`SELECT p.proname name,
      p.pronargs=0 AND p.prorettype='pg_catalog.trigger'::pg_catalog.regtype AND p.provolatile='v' AND p.prosecdef
      AND p.proconfig=ARRAY['search_path=pg_catalog']
      AND NOT EXISTS(SELECT 1 FROM aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE') safe
      FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname=$1 ORDER BY 1`,[priv]);
    if (privateFunctions.rows.some((r)=>!r.safe) || JSON.stringify(privateFunctions.rows.map((r)=>r.name))!==JSON.stringify(["admit_v1","effect_v1","fresh_receipt_v1","lifecycle_v1"])) throw new Error("GUARD_PRIVATE_FUNCTION_DRIFT");
    // This verified NOLOGIN owner is dedicated to this installation; never
    // mutate a shared migration/admin identity's global default privileges.
    await c.query(`ALTER DEFAULT PRIVILEGES FOR ROLE ${q(owner)} REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC`);
    await c.query(`GRANT USAGE,CREATE ON SCHEMA ${q(schema)} TO ${q(owner)}`);
    await c.query(`ALTER SCHEMA ${q(priv)} OWNER TO ${q(owner)}`);
    for (const table of ["command","permission","context","member_user","member_stock","member_row","effect_row","ticket"]) {
      await c.query(`ALTER TABLE ${q(priv)}.${q(table)} OWNER TO ${q(owner)}`);
    }
    for (const fn of ["lifecycle_v1()","admit_v1()","fresh_receipt_v1()","effect_v1()"] as const) {
      await c.query(`ALTER FUNCTION ${q(priv)}.${fn} OWNER TO ${q(owner)}`);
    }
    for (const fn of entrySignatures) await c.query(`ALTER FUNCTION ${q(schema)}.${fn} OWNER TO ${q(owner)}`);
    await c.query(`REVOKE CREATE ON SCHEMA ${q(schema)} FROM ${q(owner)}`);
    for (const [table, columns] of Object.entries(guardColumns)) {
      await c.query(`GRANT SELECT (${columns.map(q).join(",")}) ON ${q(schema)}.${q(table)} TO ${q(owner)}`);
    }
    for (const [table,column] of [["User","id"],["Listing","id"],["Reservation","id"],["Lot","id"],["StockVersion","version"]]) {
      await c.query(`GRANT UPDATE (${q(column!)}) ON ${q(schema)}.${q(table!)} TO ${q(owner)}`);
    }
    await c.query(`GRANT INSERT(id,kind,user_id) ON ${q(schema)}."MutationPrincipal" TO ${q(owner)}`);
    await c.query(`GRANT INSERT(user_id,variant_id,version) ON ${q(schema)}."StockVersion" TO ${q(owner)}`);
    // Freeze all granted application columns, including UPDATE rights needed
    // for SELECT FOR UPDATE. No table-wide or ciphertext repair grants.
    const acl = await c.query<{ table_name: string; column_name: string; broad: boolean; reads: boolean; inserts: boolean; updates: boolean }>(`SELECT t.relname table_name,a.attname column_name,
      has_table_privilege($1,t.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') broad,
      has_column_privilege($1,t.oid,a.attnum,'SELECT') reads,
      has_column_privilege($1,t.oid,a.attnum,'INSERT') inserts,
      has_column_privilege($1,t.oid,a.attnum,'UPDATE') updates
      FROM pg_class t JOIN pg_namespace n ON n.oid=t.relnamespace JOIN pg_attribute a ON a.attrelid=t.oid
      WHERE n.nspname=$2 AND t.relkind IN ('r','p','v') AND a.attnum>0 AND NOT a.attisdropped`, [owner,schema]);
    const reads: Readonly<Record<string,readonly string[]>> = guardColumns;
    const writes: Readonly<Record<string,readonly string[]>> = { User:["id"], Listing:["id"], Reservation:["id"], Lot:["id"], StockVersion:["version"] };
    const inserts: Readonly<Record<string,readonly string[]>> = { MutationPrincipal:["id","kind","user_id"], StockVersion:["user_id","variant_id","version"] };
    if (acl.rows.some((r) => r.broad || r.reads!==(reads[r.table_name]?.includes(r.column_name)??false) || r.updates!==(writes[r.table_name]?.includes(r.column_name)??false) || r.inserts!==(inserts[r.table_name]?.includes(r.column_name)??false))) throw new Error("GUARD_COLUMN_DRIFT");
    // Re-enable all ingress even if the isolated migrator fixture disabled it
    // to seed synthetic legacy history. Production migration already enables it.
    for (const row of (await c.query<{ tablename: string }>("SELECT tablename FROM pg_tables WHERE schemaname=$1 AND tablename<>'_prisma_migrations'", [schema])).rows) {
      await c.query(`ALTER TABLE ${q(schema)}.${q(row.tablename)} ENABLE TRIGGER guard_admit`);
    }
    await c.query(`ALTER TABLE ${q(schema)}."MutationReceipt" ENABLE TRIGGER guard_fresh_receipt`);
    await c.query("COMMIT");
  } catch (error) { await c.query("ROLLBACK"); throw error; }
}
