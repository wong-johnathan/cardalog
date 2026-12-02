import { mkdir, writeFile } from "node:fs/promises";
import { expect, test } from "vitest";
import protectedObjects from "../../../prisma/protected-objects.json";
import added025 from "../../../prisma/protected-objects-025.json";
import added028 from "../../../prisma/protected-objects-028.json";
import added030 from "../../../prisma/protected-objects-030.json";
import { entrySignatures,guardHelperSignatures } from "../../../prisma/provision-guard-owner";
import { jobSignatures } from "../../../prisma/provision-job-owner";
import { deletionEntries,deletionInternals,deletionPredicate } from "../../../prisma/deletion-contract";
import { runtimeFixture } from "./runtime-fixture";

// This is a classification inventory, NOT a test generator pretending catalog
// presence equals reached DML. Per-cell adequacy gaps remain explicit below.
test('installed table/operation/recipe inventory is closed to observed objects and records actual coverage limits',async()=>{
  const f=await runtimeFixture();try {
    const permissions=(await f.db.c.query<{recipe:string;relation_name:string;operation:string}>(`SELECT * FROM "${f.db.schema}_guard".permission ORDER BY 1,2,3`)).rows;
    const objects=(await f.db.c.query<{table:string;kind:string}>(`SELECT c.relname "table",c.relkind::text kind FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=$1 AND c.relkind IN ('r','p','v','m','f') ORDER BY 1`,[f.db.schema])).rows;
    expect(objects.map(o=>o.table).sort()).toEqual(Object.keys({...protectedObjects,...added025,...added028,...added030}).sort());
    const recipes=[...new Set(permissions.map(p=>p.recipe))].sort();
    const immutable=['MutationReceipt','MutationPrincipal','ReservationRevision','ReservationAllocation','Transfer','SaleAllocation','LedgerEntry','CostCorrection','FinancialCorrection','StockAdjustment','StockAdjustmentAllocation'];
    const references:Record<string,string[]>={
      LISTING:['admission-runtime.test.ts','ingress.test.ts'],ADJUSTMENT:['admission-runtime.test.ts','kernel.test.ts'],OUTBOX:['admission-runtime.test.ts','admission-ack.test.ts'],
      COMPLETE:['completion-runtime.test.ts','terminal-faults.test.ts','stock-lost-ack.test.ts','worker-runtime.test.ts','business-once.test.ts'],
      AUTH_REGISTER:['registration.test.ts'],SUBJECT_INIT:['subject-fence.test.ts'],SUBJECT_EFFECT:['subject-fence.test.ts','../lifecycle/deletion-faults.test.ts','../lifecycle/deletion-retention-sql.test.ts'],
      DEAL:['deal-runtime.test.ts'],COST_RECONCILE:['cost-runtime.test.ts'],DISABLE_CLEANUP:['cleanup-runtime.test.ts','cleanup-races.test.ts','cost-runtime.test.ts'],
      INVENTORY:['../inventory/mutations.test.ts','../inventory/guards.test.ts','../inventory/privacy.test.ts'],
      ADJUST:['deal-runtime.test.ts','deals-b4.test.ts'],CANCEL:['deal-runtime.test.ts','deals-b4.test.ts'],FINANCIAL_CORRECTION:['deal-runtime.test.ts','deals-b4.test.ts'],
      MESSAGE:['../social/service.test.ts'],TRUST:['../social/service.test.ts'],REPORT:['../social/service.test.ts'],MODERATION:['../social/service.test.ts'],
      INGESTION:['../ingestion/ingestion.test.ts'],
      SESSION_LOGIN:['../auth/auth-lifecycle.test.ts'],SESSION_LOGOUT:['../auth/auth-lifecycle.test.ts'],TOKEN_ISSUE:['../auth/auth-lifecycle.test.ts'],
      PASSWORD_RESET:['../auth/auth-lifecycle.test.ts'],PASSWORD_CHANGE:['../auth/auth-lifecycle.test.ts'],TOKEN_CONSUME:['../auth/auth-lifecycle.test.ts'],
      PREFERENCES:['../auth/auth-lifecycle.test.ts'],
    };
    expect(recipes.every(r=>r in references)).toBe(true);
    const cells=objects.flatMap(object=>['INSERT','UPDATE','DELETE'].flatMap(operation=>recipes.map(recipe=>{
      const supported=permissions.some(p=>p.recipe===recipe&&p.relation_name===object.table&&p.operation===operation);
      return {table:object.table,operation,recipe,
        classification:object.kind==='v'?'UNSUPPORTED_VIEW_DENIAL':immutable.includes(object.table)&&operation!=='INSERT'?'STRUCTURAL_IMMUTABLE_DENIAL':supported?'SUPPORTED_SCOPED_WRITE':'UNSUPPORTED_CLOSED_DENIAL',
        scope:supported?'fixed recipe: OLD+NEW identity/parent checks in installed immediate gate; no caller member arrays':'no recipe authority (or stronger immutable/ACL denial)',
        normal_test_references:supported?references[recipe]:['admission-runtime.test.ts','runtime-role.test.ts'],
        execution_status:supported?'REPRESENTATIVE_POSITIVES_REFERENCED':'NOT_TESTED_PER_CELL',
        limitations:'Inventory classification does not prove every operation/parent/ingress data case reached DML; source/test references require independent adequacy review'};
    })));
    const inventory={objects,permissions,recipes,cells,
      public_signatures:[...entrySignatures,...jobSignatures,...deletionEntries],private_signatures:[...guardHelperSignatures,...deletionInternals,deletionPredicate],
      internal_tickets:['StockVersion INSERT exact zero scope','MutationPrincipal INSERT exact USER/WORKER','User INSERT exact registration identity','DeletionRecord INSERT exact disabled subject','025 lifecycle: exact OLD/NEW row ticket plus closed command/subject/fence/phase; not general permission-table DML'],
      absent_object_classes:['partitioned application tables','partition children','foreign tables','materialized views','cascading application FKs'],
      ingress:{COPY:'PASS scoped Listing STDIN positive and no-entry denial; ingress.test.ts',ON_CONFLICT:'PASS actual Listing INSERT and UPDATE branches; ingress.test.ts',CASCADE:'ABSENT application cascading FK actions; ingress.test.ts asserts catalog absence and reaches synthetic owned FK child immediate denial, not production cascade acceptance',WRITABLE_VIEW:'ReadableRetainedEvidence exists: runtime SELECT/DML ungranted; no supported writable-view recipe',FUTURE_OBJECTS:'PASS object-drift.test.ts provisioning rejects new table/view/partition/column; no production startup claim'},
      acl_lifecycle:{isolation:'signature-matrix.test.ts: every installed public signature, all three unsupported levels',temporary:'signature-matrix.test.ts reached TEMP table/function shadows with actual valid seal',membership:'job-acl-paths.test.ts plus admission-installation.test.ts',defaults:'admission-installation.test.ts',overloads:'object-drift.test.ts',operators:'signature-matrix.test.ts malicious TEMP equality operator actually returns true for different UUIDs; fixed entry still rejects foreign owner',savepoints:'admission-runtime.test.ts/registration.test.ts/deal-runtime.test.ts/cost-runtime.test.ts; NOT_TESTED every stage of cleanup signatures',backend_xid_login:'Existing admission tests are representative; NOT_TESTED exhaustive cross-pool/backend/login matrix'},
      overall:'NOT_TESTED_COMPLETE_CARTESIAN_ADEQUACY; no whole-B1 acceptance from catalog or this inventory test'};
    await mkdir('.verification',{recursive:true});await writeFile('.verification/guard-closure-matrix.json',JSON.stringify(inventory,null,2)+'\n');
  }finally{await f.close();}
});
