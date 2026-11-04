import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { expect, it } from "vitest";
import { database, seed } from "./fixtures";
import { configureDedicatedFunctionCreator, provisionValidatorOwners, validatorFunctions } from "../../../prisma/provision-validator-owners";
import { completionFixture } from "./completion-fixture";
import { entrySignatures, guardHelperSignatures } from "../../../prisma/provision-guard-owner";
import { jobSignatures } from "../../../prisma/provision-job-owner";
import { deletionEntries, deletionInternals, deletionPredicate } from "../../../prisma/deletion-contract";

// This tests the validator call chain in isolation. It does NOT assert that
// granting DML alone supplies guard admission or stock serialization.
async function privilegeFixture() {
  const db = await database();
  const ids = await seed(db.c);
  const suffix = randomUUID().replaceAll("-", "");
  const roles = { domain: `vd_${suffix}`, catalogue: `vc_${suffix}`, retention: `vr_${suffix}` };
  const runtime = `rt_${suffix}`;
  const creator = `mc_${suffix}`;
  const password = randomBytes(24).toString("hex");
  const quote = (s: string) => `"${s.replaceAll('"', '""')}"`;
  for (const role of [...Object.values(roles), creator]) await db.c.query(`CREATE ROLE ${quote(role)} NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`);
  await db.c.query(`CREATE ROLE ${quote(runtime)} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS PASSWORD '${password}'`);
  const url = new URL(process.env.TEST_DATABASE_URL!); url.username = runtime; url.password = password;
  const c = new pg.Client({ connectionString: url.toString(), options: `-c search_path=${db.schema}` });
  const close = async () => {
    await c.end();
    await db.close();
    const admin = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL }); await admin.connect();
    try { for (const role of [...Object.values(roles), runtime, creator]) { await admin.query(`DROP OWNED BY ${quote(role)}`); await admin.query(`DROP ROLE ${quote(role)}`); } } finally { await admin.end(); }
  };
  try {
    await provisionValidatorOwners(db.c, db.schema, roles);
    await db.c.query(`GRANT USAGE,CREATE ON SCHEMA ${quote(db.schema)} TO ${quote(creator)}`);
    await configureDedicatedFunctionCreator(db.c, db.schema, creator);
    await db.c.query(`GRANT USAGE ON SCHEMA ${quote(db.schema)} TO ${quote(runtime)}`);
    await db.c.query(`GRANT EXECUTE ON FUNCTION valid_cost(bigint,"CostProvenance"),require_read_committed_v1() TO ${quote(runtime)}`);
    await db.c.query(`GRANT SELECT ON "User","Session","AuthToken","Lot","Reservation","ReservationRevision","ReservationAllocation","Transfer","MutationPrincipal","MutationReceipt" TO ${quote(runtime)}`);
    await db.c.query(`GRANT UPDATE ON "User","Lot","Reservation" TO ${quote(runtime)}`);
    await db.c.query(`GRANT INSERT,DELETE ON "Session","AuthToken" TO ${quote(runtime)}`);
    await db.c.query(`GRANT INSERT ON "CostCorrection","MutationReceipt","Lot","Transfer","SaleAllocation","LedgerEntry","Reservation","ReservationRevision","ReservationAllocation" TO ${quote(runtime)}`);
    await c.connect();
    return { db, ids, roles, runtime, creator, c, close };
  } catch (error) { await close(); throw error; }
}

it("restricted LOGIN executes exact cost predicate and auth/deal/cost validators without ciphertext or helper rights", async () => {
  const f = await privilegeFixture();
  try {
    expect((await f.c.query("SELECT current_user n")).rows[0].n).toBe(f.runtime);
    expect((await f.c.query(`SELECT valid_cost(NULL,'UNKNOWN') a,valid_cost(0,'RECORDED_ZERO') b,valid_cost(100,'RECORDED') c,valid_cost(0,'RECORDED') d`)).rows[0]).toEqual({ a: true, b: true, c: true, d: false });
    await f.c.query("BEGIN");
    await f.c.query('UPDATE "User" SET auth_provider=\'password\' WHERE id=$1', [f.ids.seller]);
    const session = randomUUID(); const token = randomUUID();
    await f.c.query('INSERT INTO "Session" VALUES ($1,$2,$3,now()+interval \'1 hour\',NULL)', [session, f.ids.seller, session]);
    await f.c.query('INSERT INTO "AuthToken" VALUES ($1,$2,\'RESET\',$3,now()+interval \'1 hour\',NULL)', [token, f.ids.seller, token]);
    await f.c.query('DELETE FROM "Session" WHERE id=$1', [session]);
    await f.c.query('DELETE FROM "AuthToken" WHERE id=$1', [token]);
    await f.c.query('UPDATE "Reservation" SET version=version+1 WHERE id=$1', [f.ids.reservation]);
    await f.c.query("SET CONSTRAINTS ALL IMMEDIATE"); await f.c.query("COMMIT");
    // With pending pins removed, an audited remaining-cost correction is valid.
    await f.db.c.query('UPDATE "Reservation" SET status=\'CANCELLED\' WHERE id=$1', [f.ids.reservation]);
    const receipt = randomUUID(); const correction = randomUUID();
    await f.c.query("BEGIN");
    await f.c.query('INSERT INTO "MutationReceipt"(id,principal_id,command,client_key,payload_hash,resource_kind,resource_id,result_version,outcome) VALUES ($1::uuid,$2::uuid,\'CostCorrection.v1\',$1::text,$3,\'CostCorrection\',$4::uuid,1,\'ACCEPTED\')', [receipt, f.ids.principal, "b".repeat(64), correction]);
    await f.c.query('INSERT INTO "CostCorrection"(id,lot_id,before_cents,after_cents,before_provenance,after_provenance,prior_cost_version,reason,actor_id,created_receipt_id) VALUES ($1,$2,100,0,\'RECORDED\',\'RECORDED_ZERO\',0,\'fixture\',$3,$4)', [correction, f.ids.lot, f.ids.seller, receipt]);
    await f.c.query('UPDATE "Lot" SET unit_cost_cents=0,cost_provenance=\'RECORDED_ZERO\',cost_version=1 WHERE id=$1', [f.ids.lot]);
    await f.c.query("SET CONSTRAINTS ALL IMMEDIATE"); await f.c.query("COMMIT");
    for (const sql of ['SELECT * FROM "RetainedEvidence"', 'SELECT * FROM "ReadableRetainedEvidence"', 'SELECT validate_retention_final()', 'SELECT stable_lot()', ...Object.values(f.roles).map((r) => `SET ROLE "${r}"`)]) {
      await expect(f.c.query(sql)).rejects.toMatchObject({ code: "42501" });
    }
    for (const role of Object.values(f.roles)) {
      expect((await f.db.c.query(`SELECT has_column_privilege($1,'"RetainedEvidence"','encrypted_payload','SELECT') p,has_column_privilege($1,'"RetainedEvidence"','key_ref','SELECT') k`, [role])).rows[0]).toEqual({ p: false, k: false });
    }
  } finally { await f.close(); }
});

it("final validator owners execute a positive PROCESSING terminal bundle and buyer acquisition under restricted LOGIN", async () => {
  const f = await privilegeFixture();
  try {
    await f.c.query("BEGIN");
    await completionFixture(f.c, f.ids);
    await f.c.query("SET CONSTRAINTS ALL IMMEDIATE"); await f.c.query("COMMIT");
    expect((await f.db.c.query('SELECT status FROM "Reservation"')).rows[0].status).toBe("COMPLETED");
    expect((await f.db.c.query('SELECT user_id,quantity,unit_cost_cents::text cost FROM "Lot" WHERE source_tx_id IS NOT NULL')).rows[0]).toEqual({ user_id: f.ids.buyer, quantity: 2, cost: "150" });
  } finally { await f.close(); }
});

it("seeded retention metadata validates without ciphertext rights; invalid retained deadline rejects ordinary auth writes", async () => {
  const f = await privilegeFixture();
  try {
    const subject = randomUUID();
    await f.db.c.query('INSERT INTO "User"(id,disabled_at) VALUES ($1,now())', [subject]);
    await f.db.c.query('INSERT INTO "DeletionRecord"(subject_id,effective_deleted_at,purge_at,phase) VALUES ($1,now(),(now() AT TIME ZONE \'UTC\'+interval \'6 months\') AT TIME ZONE \'UTC\',\'DELETED_COMPLETE\')', [subject]);
    await f.db.c.query('INSERT INTO "RetainedEvidence" SELECT subject_id,\'fixture\',$2,decode(\'0001\',\'hex\'),\'external-key-reference\',purge_at FROM "DeletionRecord" WHERE subject_id=$1', [subject, randomUUID()]);
    await f.c.query('UPDATE "User" SET auth_provider=\'password\' WHERE id=$1', [f.ids.seller]);
    // Owner-only isolated corruption fixture. This is not a runtime bypass.
    await f.db.c.query("BEGIN");
    await f.db.c.query('ALTER TABLE "RetainedEvidence" DISABLE TRIGGER validate_retention_final');
    await f.db.c.query('UPDATE "RetainedEvidence" SET purge_at=purge_at+interval \'1 hour\'');
    await f.db.c.query('ALTER TABLE "RetainedEvidence" ENABLE TRIGGER validate_retention_final');
    await f.db.c.query("COMMIT");
    await expect(f.c.query('UPDATE "User" SET auth_provider=\'google\' WHERE id=$1', [f.ids.seller])).rejects.toMatchObject({ code: "23514" });
    expect((await f.db.c.query('SELECT auth_provider FROM "User" WHERE id=$1', [f.ids.seller])).rows[0].auth_provider).toBe("password");
  } finally { await f.close(); }
});

it("function/column ACL inventory is closed, repeatable, and cannot be shadowed through temp search_path", async () => {
  const f = await privilegeFixture();
  try {
    await provisionValidatorOwners(f.db.c, f.db.schema, f.roles);
    const allFunctions = (await f.db.c.query(`SELECT p.proname name,p.provolatile volatility,p.prosecdef definer,r.rolname owner,p.proconfig config,
      pg_catalog.has_function_privilege($2,p.oid,'EXECUTE') runtime_exec
      FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace JOIN pg_catalog.pg_roles r ON r.oid=p.proowner
      WHERE n.nspname=$1 ORDER BY p.proname`, [f.db.schema, f.runtime])).rows;
    const admissionNames=[...entrySignatures,...guardHelperSignatures,...jobSignatures,...deletionEntries,...deletionInternals,deletionPredicate].map(s=>s.split('(')[0]!).sort();
    const admission=allFunctions.filter(r=>admissionNames.includes(r.name));
    expect(admission.map(r=>r.name)).toEqual(admissionNames);
    for(const row of admission) {
      expect(row.definer).toBe(true);
      expect(row.volatility).toBe('v');
      expect(row.config).toEqual(['search_path=pg_catalog']);
      expect(row.runtime_exec).toBe(false); // This validator-only LOGIN has no entry/helper/job grants.
    }
    const inventory=allFunctions.filter(r=>!admissionNames.includes(r.name));
    const expected = [...Object.values(validatorFunctions).flat(), "valid_cost", "require_read_committed_v1"].sort();
    expect(inventory.map((r) => r.name)).toEqual(expected);
    for (const row of inventory) {
      const category = (["domain", "catalogue", "retention"] as const).find((kind) => (validatorFunctions[kind] as readonly string[]).includes(row.name));
      expect(row.definer).toBe(category !== undefined);
      expect(row.volatility).toBe(row.name === "valid_cost" ? "i" : "v");
      expect(row.runtime_exec).toBe(["valid_cost", "require_read_committed_v1"].includes(row.name));
      if (category) expect(row.owner).toBe(f.roles[category]);
      expect(row.config).toEqual([row.name === "require_read_committed_v1" ? "search_path=pg_catalog" : `search_path=pg_catalog, ${f.db.schema}, pg_temp`]);
    }
    await f.c.query('CREATE TEMP TABLE "RetainedEvidence"(subject_id uuid,purge_at timestamptz)');
    await f.c.query('CREATE TEMP TABLE "DeletionRecord"(subject_id uuid,purge_at timestamptz,phase text)');
    await f.c.query('CREATE TEMP TABLE "ReservationRevision"(id uuid,reservation_id uuid,prior_revision_id uuid)');
    await f.c.query(`SET search_path=pg_temp,${f.db.schema}`);
    await f.c.query(`UPDATE "${f.db.schema}"."Reservation" SET version=version+1 WHERE id=$1`, [f.ids.reservation]);
    await f.c.query(`UPDATE "${f.db.schema}"."User" SET auth_provider='password' WHERE id=$1`, [f.ids.seller]);
    await f.db.c.query(`SET ROLE "${f.creator}"`);
    await f.db.c.query('CREATE FUNCTION future_unclassified() RETURNS integer LANGUAGE sql AS \'SELECT 1\'');
    await f.db.c.query("RESET ROLE");
    expect((await f.db.c.query("SELECT has_function_privilege($1,'future_unclassified()','EXECUTE') p", [f.runtime])).rows[0].p).toBe(false);
    await expect(f.c.query("SELECT future_unclassified()")).rejects.toMatchObject({ code: "42501" });
    await expect(provisionValidatorOwners(f.db.c, f.db.schema, f.roles)).rejects.toThrow("VALIDATOR_FUNCTION_INVENTORY_DRIFT");
    await f.db.c.query("DROP FUNCTION future_unclassified()");
    await f.db.c.query("ALTER FUNCTION validate_retention_final() SET search_path=public");
    await expect(provisionValidatorOwners(f.db.c, f.db.schema, f.roles)).rejects.toThrow("VALIDATOR_FUNCTION_INVENTORY_DRIFT");
    await f.db.c.query(`ALTER FUNCTION validate_retention_final() SET search_path=pg_catalog,${f.db.schema},pg_temp`);
    // Reject drift, rather than revoking an unrelated existing grant silently.
    await f.db.c.query(`GRANT SELECT ON "RetainedEvidence" TO "${f.roles.retention}"`);
    await expect(provisionValidatorOwners(f.db.c, f.db.schema, f.roles)).rejects.toThrow("VALIDATOR_COLUMN_PRIVILEGE_DRIFT");
  } finally { await f.close(); }
});

it("provisioning refuses runtime/owner aliases and cannot commit an existing caller transaction", async () => {
  const f = await privilegeFixture();
  try {
    await expect(configureDedicatedFunctionCreator(f.db.c, f.db.schema, f.runtime)).rejects.toThrow("FUNCTION_CREATOR_NOT_ISOLATED");
    await expect(provisionValidatorOwners(f.db.c, f.db.schema, { ...f.roles, domain: f.runtime })).rejects.toThrow("UNSAFE_VALIDATOR_OWNER");
    await f.db.c.query("BEGIN");
    await f.db.c.query('UPDATE "User" SET auth_provider=\'uncommitted\' WHERE id=$1', [f.ids.seller]);
    await expect(provisionValidatorOwners(f.db.c, f.db.schema, f.roles)).rejects.toThrow("PROVISION_REQUIRES_IDLE_CONNECTION");
    await expect(configureDedicatedFunctionCreator(f.db.c, f.db.schema, f.creator)).rejects.toThrow("PROVISION_REQUIRES_IDLE_CONNECTION");
    await f.db.c.query("ROLLBACK");
    expect((await f.db.c.query('SELECT auth_provider FROM "User" WHERE id=$1', [f.ids.seller])).rows[0].auth_provider).toBeNull();
  } finally { await f.close(); }
});

it.each(["READ UNCOMMITTED", "REPEATABLE READ", "SERIALIZABLE"])("rejects actual %s before privileged authority; custom GUC cannot attest RC", async (isolation) => {
  const f = await privilegeFixture();
  try {
    await f.c.query(`BEGIN ISOLATION LEVEL ${isolation}`);
    await f.c.query('SELECT count(*) FROM "User"'); // Establish the real snapshot before the RC precondition.
    await f.c.query("SET LOCAL cardalog.guard='read committed'");
    await expect(f.c.query("SELECT require_read_committed_v1()")).rejects.toMatchObject({ code: "0A000" });
    await expect(f.c.query("SELECT 1")).rejects.toMatchObject({ code: "25P02" });
    await f.c.query("ROLLBACK");
    await f.c.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    await f.c.query("SELECT require_read_committed_v1()"); await f.c.query("COMMIT");
  } finally { await f.close(); }
});
