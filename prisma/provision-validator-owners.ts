import type pg from "pg";
import { entrySignatures, guardHelperSignatures } from "./provision-guard-owner";
import { jobSignatures } from "./provision-job-owner";
import { assertFunctionBodies } from './function-body-contract';
import { deletionEntries, deletionInternals, deletionPredicate } from './deletion-contract';

export type ValidatorOwners = Readonly<{ domain: string; catalogue: string; retention: string }>;
const identifier = (name: string) => `"${name.replaceAll('"', '""')}"`;

// This is migrator-only tooling, never an application entry. Roles must already
// exist and be isolated NOLOGIN owners. No CREATE ROLE, passwords, runtime
// memberships or runtime DML grants occur here. Shared-role defaults are untouched.
// Exact body dependencies of migrations001–004; no SELECT ALL TABLES fallback.
export const validatorColumns = {
  domain: {
    ReservationRevision: ["id", "reservation_id", "prior_revision_id", "revision_no", "quantity", "agreed_unit_price_cents", "effective_cost_total_cents", "recorded_quantity", "defaulted_quantity"],
    ReservationAllocation: ["id", "reservation_id", "revision_id", "lot_id", "quantity", "effective_unit_cost_cents", "defaulted", "ordinal", "lot_cost_version", "source_unit_cost_cents", "cost_provenance", "variant_id", "condition"],
    Reservation: ["id", "seller_id", "buyer_id", "variant_id", "condition", "quantity", "status", "current_revision_id", "original_revision_id", "agreed_unit_price_cents", "completed_cause"],
    Lot: ["id", "user_id", "variant_id", "condition", "quantity", "cost_version", "unit_cost_cents", "cost_provenance", "source_tx_id", "acquired_at", "fifo_tie_id"],
    Listing: ["seller_id", "variant_id", "condition", "quantity", "status"],
    Transfer: ["id", "reservation_id", "reservation_revision_id", "from_user_id", "to_user_id", "variant_id", "condition", "quantity", "buyer_cost_cents", "completed_cause"],
    LedgerEntry: ["id", "transfer_id", "user_id", "kind", "reservation_id", "variant_id", "condition", "quantity", "proceeds_cents", "cost_cents", "gross_cents"],
    SaleAllocation: ["transfer_id", "reservation_allocation_id", "quantity", "lot_id", "variant_id", "condition", "source_unit_cost_cents", "cost_provenance", "effective_unit_cost_cents", "defaulted"],
    StockAdjustmentAllocation: ["adjustment_id", "lot_id", "variant_id", "condition"],
    StockAdjustment: ["id", "user_id"],
    CostCorrection: ["lot_id", "before_cents", "after_cents", "before_provenance", "after_provenance", "prior_cost_version", "actor_id"],
    CounterpartAcquisition: ["id","owner_id","lot_id","variant_id","condition","acquired_at","fifo_tie_id","original_quantity","agreed_unit_cost_cents","terminal_effect_id"],
    CounterpartBusiness: ["owner_id","role","outcome","variant_id","condition","agreed_quantity","agreed_unit_price_cents","terminal_effect_id","acquisition_id","ledger_entry_id"],
    CounterpartConversation: ["id","owner_id"], CounterpartReadWatermark: ["owner_id","conversation_id"],
    RetentionInventory: ["subject_id","kind","expires_at"], DeletionRecord: ["subject_id","purge_at"],
  },
  catalogue: {
    SourceIdentity: ["game_code", "target_kind", "target_id"],
    Card: ["id", "game_code"], Printing: ["id", "card_id"], Variant: ["id", "printing_id"],
  },
  retention: {
    RetainedEvidence: ["subject_id", "purge_at"], DeletionRecord: ["subject_id", "purge_at", "phase"],
    Reservation: ["seller_id", "buyer_id", "status"],
    User: ["id", "disabled_at", "email_norm", "password_hash", "google_sub"],
    Session: ["user_id"], AuthToken: ["user_id"], UserProfile: ["user_id"], ShareSetting: ["user_id"], PreferredGame: ["user_id"],
  },
} as const;
export const validatorFunctions = {
  domain: ["stable_reservation", "stable_lot", "validate_domain_final", "validate_lot_cost_audit", "validate_compacted_final", "immutable_evidence"],
  catalogue: ["validate_source_identity", "validate_source_targets_final"],
  retention: ["validate_retention_final"],
} as const;

export async function configureDedicatedFunctionCreator(client: pg.Client, schema: string, role: string) {
  if (client.getTransactionStatus() !== "I") throw new Error("PROVISION_REQUIRES_IDLE_CONNECTION");
  await client.query("BEGIN");
  try {
    const found = await client.query<{ unsafe: boolean }>(`SELECT
      (r.rolcanlogin OR r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls
       OR EXISTS(SELECT 1 FROM pg_catalog.pg_auth_members m WHERE m.member=r.oid OR m.roleid=r.oid)
       OR EXISTS(SELECT 1 FROM pg_catalog.pg_namespace n WHERE n.nspname<>$2 AND pg_catalog.has_schema_privilege(r.oid,n.oid,'CREATE'))
       OR EXISTS(SELECT 1 FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace WHERE p.proowner=r.oid AND n.nspname<>$2)) unsafe
      FROM pg_catalog.pg_roles r WHERE r.rolname=$1`, [role,schema]);
    if (found.rows.length !== 1 || found.rows[0]!.unsafe) throw new Error("FUNCTION_CREATOR_NOT_ISOLATED");
    // Global default ACL for THIS verified isolated creator, not the shared
    // installer/admin or an unrelated role. IN SCHEMA cannot do this.
    await client.query(`ALTER DEFAULT PRIVILEGES FOR ROLE ${identifier(role)} REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC`);
    await client.query("COMMIT");
  } catch (error) { await client.query("ROLLBACK"); throw error; }
}

export async function provisionValidatorOwners(client: pg.Client, schema: string, owners: ValidatorOwners) {
  if (client.getTransactionStatus() !== "I") throw new Error("PROVISION_REQUIRES_IDLE_CONNECTION");
  const names = Object.values(owners);
  if (new Set(names).size !== names.length) throw new Error("VALIDATOR_OWNERS_MUST_BE_DISTINCT");
  await client.query("BEGIN");
  try {
    const functions = await client.query<{ name: string; signature_ok: boolean }>(`SELECT p.proname name,
      (CASE WHEN p.proname='valid_cost' THEN p.pronargs=2 AND p.proargtypes[0]='pg_catalog.int8'::pg_catalog.regtype
        AND p.proargtypes[1]=(SELECT t.oid FROM pg_catalog.pg_type t JOIN pg_catalog.pg_namespace n ON n.oid=t.typnamespace WHERE n.nspname=$1 AND t.typname='CostProvenance')
        AND p.prorettype='pg_catalog.bool'::pg_catalog.regtype
      ELSE p.pronargs=0 AND p.prorettype=CASE WHEN p.proname='require_read_committed_v1' THEN 'pg_catalog.void'::pg_catalog.regtype ELSE 'pg_catalog.trigger'::pg_catalog.regtype END END
      AND p.provolatile=CASE WHEN p.proname='valid_cost' THEN 'i'::"char" ELSE 'v'::"char" END
      AND (p.proname NOT IN ('valid_cost','require_read_committed_v1') OR NOT p.prosecdef)
      AND p.proconfig=ARRAY[CASE WHEN p.proname='require_read_committed_v1' THEN 'search_path=pg_catalog'
        ELSE pg_catalog.format('search_path=pg_catalog, %I, pg_temp',$1) END]
      AND NOT EXISTS(SELECT 1 FROM pg_catalog.aclexplode(coalesce(p.proacl,pg_catalog.acldefault('f',p.proowner))) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE')) signature_ok
      FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname=$1
      AND NOT (p.proname=ANY($2::text[]))`, [schema,[...entrySignatures,...guardHelperSignatures,...jobSignatures,...deletionEntries,...deletionInternals,deletionPredicate].map(s=>s.split('(')[0])]);
    const expectedFunctions = [...Object.values(validatorFunctions).flat(), "valid_cost", "require_read_committed_v1"].sort();
    if (functions.rows.some((f) => !f.signature_ok) || JSON.stringify(functions.rows.map((f) => f.name).sort()) !== JSON.stringify(expectedFunctions)) {
      throw new Error("VALIDATOR_FUNCTION_INVENTORY_DRIFT");
    }
    // Prevent accidentally using the schema owner, a runtime login, a superuser,
    // inherited authority or an owner reachable via membership as a validator.
    const found = await client.query<{ rolname: string; unsafe: boolean }>(`SELECT r.rolname,
      (r.rolcanlogin OR r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls
       OR EXISTS(SELECT 1 FROM pg_catalog.pg_auth_members m WHERE m.member=r.oid OR m.roleid=r.oid)
       OR EXISTS(SELECT 1 FROM pg_catalog.pg_namespace n WHERE n.nspname=$2 AND n.nspowner=r.oid)) unsafe
      FROM pg_catalog.pg_roles r WHERE r.rolname=ANY($1::text[])`, [names, schema]);
    if (found.rows.length !== names.length || found.rows.some((r) => r.unsafe)) throw new Error("UNSAFE_VALIDATOR_OWNER");
    await assertFunctionBodies(client,schema);
    // Installation may be repeated, but refuses unexpected preexisting grants
    // rather than silently revoking unrelated cluster privileges.
    for (const category of ["domain", "catalogue", "retention"] as const) {
      const role = identifier(owners[category]);
      await client.query(`GRANT USAGE ON SCHEMA ${identifier(schema)} TO ${role}`);
      if(category==='domain') await client.query(`GRANT EXECUTE ON FUNCTION ${identifier(schema)}.${deletionPredicate} TO ${role}`);
      for (const [table, columns] of Object.entries(validatorColumns[category])) {
        await client.query(`GRANT SELECT (${columns.map(identifier).join(",")}) ON ${identifier(schema)}.${identifier(table)} TO ${role}`);
      }
      for (const fn of validatorFunctions[category]) {
        const target = `${identifier(schema)}.${identifier(fn)}()`;
        // ALTER OWNER requires CREATE on the schema for the new owner. Grant
        // temporarily inside this transaction, then revoke before returning.
        await client.query(`GRANT CREATE ON SCHEMA ${identifier(schema)} TO ${role}`);
        await client.query(`ALTER FUNCTION ${target} OWNER TO ${role}`);
        await client.query(`ALTER FUNCTION ${target} SECURITY DEFINER`);
        await client.query(`REVOKE CREATE ON SCHEMA ${identifier(schema)} FROM ${role}`);
      }
      const permissions = await client.query<{ table_name: string; column_name: string; table_rights: boolean; writes: boolean; reads: boolean }>(`SELECT c.relname table_name,a.attname column_name,
        pg_catalog.has_table_privilege($1,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') table_rights,
        pg_catalog.has_column_privilege($1,c.oid,a.attnum,'INSERT,UPDATE,REFERENCES') writes,
        pg_catalog.has_column_privilege($1,c.oid,a.attnum,'SELECT') reads
        FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
        JOIN pg_catalog.pg_attribute a ON a.attrelid=c.oid
        WHERE n.nspname=$2 AND c.relkind IN ('r','p','v','m') AND a.attnum>0 AND NOT a.attisdropped`, [owners[category],schema]);
      const expected: Readonly<Record<string, readonly string[]>> = validatorColumns[category];
      if (permissions.rows.some((p) => p.table_rights || p.writes || p.reads !== (expected[p.table_name]?.includes(p.column_name) ?? false))) {
        throw new Error("VALIDATOR_COLUMN_PRIVILEGE_DRIFT");
      }
    }
    await client.query("COMMIT");
  } catch (error) { await client.query("ROLLBACK"); throw error; }
}
