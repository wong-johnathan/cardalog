import { describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { ingestionFixture } from "./fixture";
import { prepareFixturePage } from "../../../src/server/ingestion/adapter";
import { catalogueFixtures } from "../../../fixtures/catalogue/corpus";
import { seed } from "../schema/fixtures";
const rows = catalogueFixtures.filter(r => r.game === "MTG");
const page = () => prepareFixturePage(rows, "page:00/+opaque", null);
async function counts(f: Awaited<ReturnType<typeof ingestionFixture>>) {
  return (await f.c.query('SELECT (SELECT count(*)::int FROM "Card") cards,(SELECT count(*)::int FROM "Printing") printings,(SELECT count(*)::int FROM "Variant") variants,(SELECT count(*)::int FROM "SourceIdentity") mappings,(SELECT count(*)::int FROM "PricePoint") prices,(SELECT count(DISTINCT set_code)::int FROM "Printing") sets')).rows[0];
}
describe("guarded fixture ingestion", () => {
  it("retains same bare IDs in distinct source namespaces as verified mapping and ambiguity evidence, never a name merge", async () => {
    const f = await ingestionFixture(); try {
      await f.apply(page());
      const before = await counts(f);
      const mappings = (await f.c.query('SELECT * FROM "SourceIdentity" ORDER BY source_id')).rows;
      await f.db.c.query(`INSERT INTO "${f.db.schema}_jobs".capability VALUES($1,'ingestion.v1','ingestion','SYNTHETIC:v2:MTG')`, [f.role]);
      const proof = (await f.c.query("SELECT * FROM claim_job_v1('ingestion','SYNTHETIC:v2:MTG',60)")).rows[0];
      const other = { ...page(), source: "SYNTHETIC:v2", previous_cursor: null, rows: [page().rows[0]!] };
      const result = await f.apply(other, f.c, proof);
      expect(await f.apply(other, f.c, proof)).toEqual(result);
      expect(await counts(f)).toEqual(before);
      expect((await f.c.query('SELECT * FROM "SourceIdentity" ORDER BY source_id')).rows).toEqual(mappings);
      const bareId = other.rows[0]!.source_id;
      expect((await f.c.query(`SELECT source,source_id,target_id FROM "SourceIdentity" WHERE source_id=$1`, [bareId])).rows).toEqual([
        { source: "SYNTHETIC:v1", source_id: bareId, target_id: mappings.find(r => r.source_id === bareId)!.target_id },
      ]);
      expect((await f.c.query(`SELECT source,source_id,reason,payload_ref FROM "Quarantine" WHERE source='SYNTHETIC:v2'`)).rows).toEqual([
        { source: "SYNTHETIC:v2", source_id: bareId, reason: "AMBIGUOUS_IDENTITY", payload_ref: expect.stringMatching(/^sha256:[a-f0-9]{64}$/) },
      ]);
      expect((await f.c.query('SELECT attempted_count,accepted_count,quarantine_count FROM "WorkerJob" WHERE id=$1', [proof.job_id])).rows[0]).toEqual({ attempted_count: 1, accepted_count: 0, quarantine_count: 1 });
    } finally { await f.close(); }
  });
  it("deduplicates repeated and reordered identities inside a page and across new checkpoints", async () => {
    const f = await ingestionFixture(); try {
      expect(await counts(f)).toEqual({ cards: 0, printings: 0, variants: 0, mappings: 0, prices: 0, sets: 0 });
      const a = page();
      const duplicate = { ...a, rows: [a.rows[2]!, a.rows[0]!, a.rows[0]!, a.rows[1]!] };
      await f.apply(duplicate);
      const after = { cards: 1, printings: 2, variants: 3, mappings: 3, prices: 3, sets: 1 };
      expect(await counts(f)).toEqual(after);
      await f.apply({ ...duplicate, cursor: "reordered", previous_cursor: a.cursor, rows: [...duplicate.rows].reverse() });
      expect(await counts(f)).toEqual(after);
      expect((await f.c.query('SELECT attempted_count,accepted_count,quarantine_count FROM "WorkerJob"')).rows[0]).toEqual({ attempted_count: 8, accepted_count: 8, quarantine_count: 0 });
      for (const sql of [
        'SELECT source,source_id FROM "SourceIdentity" GROUP BY source,source_id HAVING count(*)>1',
        'SELECT printing_id,finish,language FROM "Variant" GROUP BY printing_id,finish,language HAVING count(*)>1',
        'SELECT variant_id,source,currency,quote_type,as_of FROM "PricePoint" GROUP BY variant_id,source,currency,quote_type,as_of HAVING count(*)>1',
      ]) expect((await f.c.query(sql)).rows).toEqual([]);
    } finally { await f.close(); }
  });
  it.each([{ currency: "EUR" }, { source_scope: null }])("rejects direct SQL price envelope %j atomically, without advancing the checkpoint", async extra => {
    const f = await ingestionFixture(); try {
      const a = page(); await f.apply(a);
      const before = await counts(f);
      const job = (await f.c.query('SELECT * FROM "WorkerJob"')).rows;
      const receipts = (await f.c.query('SELECT * FROM "MutationReceipt"')).rows;
      // Deliberately bypass the TypeScript adapter and send hostile JSON to SQL.
      await expect(f.apply({ ...a, cursor: "invalid-price", previous_cursor: a.cursor, rows: [
        { ...a.rows[0]!, source_id: "rolled-back-variant", source_card_id: "rolled-back-card", source_printing_id: "rolled-back-printing", name: "Must roll back" },
        { ...a.rows[1]!, ...extra },
      ] })).rejects.toMatchObject({ code: "22023", message: "VALIDATION" });
      expect(await counts(f)).toEqual(before);
      expect((await f.c.query('SELECT * FROM "WorkerJob"')).rows).toEqual(job);
      expect((await f.c.query('SELECT * FROM "MutationReceipt"')).rows).toEqual(receipts);
    } finally { await f.close(); }
  });
  it("accepts exactly five failure retries, recovers delivery receipts, then refuses the sixth without effects", async () => {
    const f = await ingestionFixture(); try {
      await f.apply(page()); const before = await counts(f);
      const fail = (attempt: number) => f.c.query("SELECT record_ingestion_failure_v1($1,$2,$3,'TRANSPORT',$4) receipt", [f.lease.job_id, f.lease.run_id, f.lease.fence, `attempt-${attempt}`]);
      const receipts = new Set<string>();
      for (let attempt = 1; attempt <= 5; attempt++) {
        const receipt = (await fail(attempt)).rows[0]!.receipt;
        receipts.add(receipt);
        expect((await fail(attempt)).rows[0]!.receipt).toBe(receipt);
        expect((await f.c.query('SELECT retries,retried_count,last_error,status,cursor,completed_at FROM "WorkerJob"')).rows[0]).toEqual({ retries: attempt, retried_count: attempt, last_error: "TRANSPORT", status: "RUNNING", cursor: page().cursor, completed_at: null });
      }
      expect(receipts.size).toBe(5);
      const job = (await f.c.query('SELECT * FROM "WorkerJob"')).rows;
      const stored = (await f.c.query('SELECT * FROM "MutationReceipt" ORDER BY id')).rows;
      await expect(fail(6)).rejects.toMatchObject({ code: "22023", message: "RETRY_EXHAUSTED" });
      expect((await f.c.query('SELECT * FROM "WorkerJob"')).rows).toEqual(job);
      expect((await f.c.query('SELECT * FROM "MutationReceipt" ORDER BY id')).rows).toEqual(stored);
      expect(stored.filter(r => r.command === "IngestFailure.v1")).toHaveLength(5);
      expect(await counts(f)).toEqual(before);
    } finally { await f.close(); }
  });
  it("serializes overlapping sessions and returns one committed receipt for a duplicate page", async () => {
    const f = await ingestionFixture(); try {
      const second = await f.connect();
      const pid = (await second.query("SELECT pg_backend_pid() pid")).rows[0]!.pid;
      await f.c.query("BEGIN"); const first = await f.apply(page());
      const pending = f.apply(page(), second);
      let blocked = false;
      for (let attempt = 0; attempt < 100 && !blocked; attempt++) {
        blocked = (await f.db.c.query("SELECT cardinality(pg_blocking_pids($1))>0 blocked", [pid])).rows[0]!.blocked;
        if (!blocked) await new Promise(resolve => setTimeout(resolve, 10));
      }
      expect(blocked).toBe(true); await f.c.query("COMMIT"); expect(await pending).toEqual(first);
      expect((await f.c.query('SELECT count(*)::int n FROM "MutationReceipt"')).rows[0]!.n).toBe(1);
    } finally { await f.close(); }
  });
  it("atomically commits exact counts and opaque checkpoint; duplicate pages recover without effects", async () => {
    const f = await ingestionFixture(); try {
      const first = await f.apply(page()); const again = await f.apply(page()); expect(again).toEqual(first);
      const counts = (await f.c.query('SELECT (SELECT count(*)::int FROM "Card") cards,(SELECT count(*)::int FROM "Printing") printings,(SELECT count(*)::int FROM "Variant") variants,(SELECT count(*)::int FROM "SourceIdentity") mappings,(SELECT count(*)::int FROM "PricePoint") prices')).rows[0];
      // Frozen 001 CHECKs permit English only: the fourth Japanese fixture is
      // deliberately quarantined, not coerced to English or silently dropped.
      expect(counts).toEqual({ cards: 1, printings: 2, variants: 3, mappings: 3, prices: 3 });
      expect((await f.c.query('SELECT cursor,attempted_count,accepted_count,quarantine_count FROM "WorkerJob"')).rows[0]).toEqual({ cursor: "page:00/+opaque", attempted_count: 4, accepted_count: 3, quarantine_count: 1 });
      await expect(f.apply({ ...page(), rows: [] })).rejects.toThrow(/IDEMPOTENCY_CONFLICT/);
    } finally { await f.close(); }
  });
  it("rolls back writes before checkpoint, recovers after committed checkpoint and retains last good on transport failure", async () => {
    const f = await ingestionFixture(); try {
      await f.c.query("BEGIN"); await f.apply(page()); await f.c.query("ROLLBACK");
      expect((await f.c.query('SELECT count(*)::int n FROM "Variant"')).rows[0]!.n).toBe(0);
      await f.apply(page());
      await f.c.query("SELECT record_ingestion_failure_v1($1,$2,$3,'TRANSPORT','attempt-1')", [f.lease.job_id, f.lease.run_id, f.lease.fence]);
      await f.c.query("SELECT record_ingestion_failure_v1($1,$2,$3,'TRANSPORT','attempt-1')", [f.lease.job_id, f.lease.run_id, f.lease.fence]);
      expect((await f.c.query('SELECT count(*)::int n FROM "PricePoint"')).rows[0]!.n).toBe(3);
      expect((await f.c.query('SELECT retries FROM "WorkerJob"')).rows[0]!.retries).toBe(1);
    } finally { await f.close(); }
  });
  it("rejects old fences and cross-service capabilities both directions, including seal and failure", async () => {
    const f = await ingestionFixture(); try {
      const t = await f.connect(f.transfer);
      const ids = await seed(f.db.c);
      await f.db.c.query(`UPDATE "${f.db.schema}_jobs".capability SET source=$1 WHERE login=$2`, [ids.reservation, f.transfer]);
      const transferLease = (await t.query("SELECT * FROM claim_job_v1('auto-transfer',$1,60)", [ids.reservation])).rows[0];
      // Both logins have both command registrations. Denial must come from the
      // service/job capability boundary, not a missing command or EXECUTE grant.
      await f.db.c.query(`INSERT INTO "${f.db.schema}_guard".command VALUES($1,'Complete.v1','COMPLETE',1),($2,'IngestPage.v1','INGESTION',1),($2,'IngestFailure.v1','INGESTION',1)`, [f.role, f.transfer]);
      const ingestionBefore = (await f.c.query('SELECT * FROM "WorkerJob" WHERE id=$1', [f.lease.job_id])).rows;
      const transferBefore = (await t.query('SELECT * FROM "WorkerJob" WHERE id=$1', [transferLease.job_id])).rows;
      await expect(f.apply(page(), t)).rejects.toThrow(/FORBIDDEN/);
      await expect(f.apply(page(), f.c, transferLease)).rejects.toThrow(/FORBIDDEN/);
      const enter = "SELECT enter_worker_v1('Complete.v1','auto-transfer.v1',$1,$2,$3,$4,$5,$6,$7,'x',repeat('a',64),$8)";
      const args = [transferLease.job_id, transferLease.run_id, transferLease.fence, ids.reservation, ids.seller, ids.buyer, ids.variant, ids.receipt];
      await expect(f.c.query(enter, args)).rejects.toThrow(/FORBIDDEN/);
      await expect(t.query(enter, [f.lease.job_id, f.lease.run_id, f.lease.fence, ...args.slice(3)])).rejects.toThrow(/FORBIDDEN/);
      // Historical enter_worker_v1 is explicitly transfer-only, even when the
      // caller supplies a valid ingestion capability, command and lease.
      const ingestionEnter = "SELECT enter_worker_v1('Complete.v1','ingestion.v1',$1,$2,$3,$4,$5,$6,$7,'x',repeat('a',64),$8)";
      await expect(f.c.query(ingestionEnter, [f.lease.job_id, f.lease.run_id, f.lease.fence, ...args.slice(3)])).rejects.toMatchObject({ code: "42501", message: "FORBIDDEN" });
      await expect(f.c.query("SELECT record_ingestion_failure_v1($1,$2,$3,'TRANSPORT','cross')", [transferLease.job_id, transferLease.run_id, transferLease.fence])).rejects.toMatchObject({ code: "42501", message: "FORBIDDEN" });
      await t.query("BEGIN"); await t.query(enter, args);
      await expect(t.query("SELECT seal_ingestion_v1($1)", [ids.receipt])).rejects.toThrow(/FORBIDDEN/); await t.query("ROLLBACK");
      await expect(t.query("SELECT record_ingestion_failure_v1($1,$2,$3,'TRANSPORT','attempt-1')", [f.lease.job_id, f.lease.run_id, f.lease.fence])).rejects.toThrow(/FORBIDDEN/);
      await expect(f.c.query("SELECT seal_ingestion_v1($1)", [transferLease.job_id])).rejects.toThrow();
      expect((await f.c.query('SELECT * FROM "WorkerJob" WHERE id=$1', [f.lease.job_id])).rows).toEqual(ingestionBefore);
      expect((await t.query('SELECT * FROM "WorkerJob" WHERE id=$1', [transferLease.job_id])).rows).toEqual(transferBefore);
      // The owner-only ingestion entry is exercised through its public page
      // wrapper, including checkpoint and seal, not extra runtime helper grants.
      const positive = await f.apply(page());
      expect((await f.db.c.query('SELECT p.service_name,r.command,r.resource_id FROM "MutationReceipt" r JOIN "MutationPrincipal" p ON p.id=r.principal_id WHERE r.id=$1', [positive.receipt_id])).rows[0]).toEqual({ service_name: "ingestion.v1", command: "IngestPage.v1", resource_id: f.lease.job_id });
      expect((await f.c.query('SELECT cursor,accepted_count FROM "WorkerJob" WHERE id=$1', [f.lease.job_id])).rows[0]).toEqual({ cursor: page().cursor, accepted_count: 3 });
      await expect(f.apply(page(), f.c, { ...f.lease, fence: "99" })).rejects.toThrow(/FORBIDDEN/);
      await f.db.c.query('ALTER TABLE "WorkerJob" DISABLE TRIGGER guard_admit');
      await f.db.c.query('UPDATE "WorkerJob" SET lease_until=now()-interval \'1 second\' WHERE id=$1', [f.lease.job_id]);
      await f.db.c.query('ALTER TABLE "WorkerJob" ENABLE TRIGGER guard_admit');
      const successor = (await f.c.query("SELECT * FROM takeover_job_v1('ingestion','SYNTHETIC:v1:MTG',60)")).rows[0];
      await expect(f.apply(page())).rejects.toThrow(/FORBIDDEN/);
      await f.apply(page(), f.c, successor);
    } finally { await f.close(); }
  });
  it("quarantines ambiguous namespace/name joins, invalid mapping and unknown rights without copying provider art", async () => {
    const f = await ingestionFixture(); try {
      await f.apply(page());
      const bad = { ...page(), cursor: "page:1", previous_cursor: page().cursor, rows: [
        { ...page().rows[0]!, source_card_id: "another-identity", source_id: "ambiguous:00" },
        { ...page().rows[1]!, source_id: "bad-map", language: "xx", finish: "UNKNOWN" },
        { ...page().rows[2]!, source_id: "unknown-rights", rights: "UNKNOWN", image_url: "https://private.example/art" },
      ] };
      await f.apply(bad);
      expect((await f.c.query('SELECT reason FROM "Quarantine" ORDER BY reason')).rows.map(r => r.reason)).toEqual(["AMBIGUOUS_IDENTITY", "RIGHTS_UNKNOWN", "UNSUPPORTED_VARIANT", "UNSUPPORTED_VARIANT"]);
      expect(JSON.stringify((await f.c.query('SELECT * FROM "Quarantine"')).rows)).not.toContain("private.example");
      expect((await f.c.query('SELECT count(*)::int n FROM "Variant"')).rows[0]!.n).toBe(3);
    } finally { await f.close(); }
  });
  it("older batches do not regress newer attributes or prices and same timestamp conflict is visible", async () => {
    const f = await ingestionFixture(); try {
      const a = page(); await f.apply(a);
      const newer = { ...a, cursor: "new", previous_cursor: a.cursor, observed_at: "2026-01-03T00:00:00Z", rows: a.rows.map(r => ({ ...r, attributes: { ...r.attributes, mana_value: 4 }, price_cents: "500" })) };
      await f.apply(newer);
      await f.apply({ ...a, cursor: "older", previous_cursor: "new" });
      const card = (await f.c.query('SELECT gameplay_fields FROM "Card"')).rows[0]!.gameplay_fields;
      expect(card.mana_value).toBe(4);
      expect((await f.c.query('SELECT value_cents::text FROM "PricePoint" ORDER BY as_of DESC LIMIT 1')).rows[0]!.value_cents).toBe("500");
      expect((await f.c.query('SELECT count(*)::int n FROM "Quarantine" WHERE reason=\'OUT_OF_ORDER\'')).rows[0]!.n).toBe(3);
      await f.apply({ ...newer, cursor: "conflict", previous_cursor: "older", rows: newer.rows.map(r => ({ ...r, price_cents: "999" })) });
      expect((await f.c.query('SELECT count(*)::int n FROM "Quarantine" WHERE reason=\'PRICE_CONFLICT\'')).rows[0]!.n).toBe(3);
      expect((await f.c.query('SELECT DISTINCT value_cents::text FROM "PricePoint" WHERE as_of=\'2026-01-03T00:00:00Z\'')).rows).toEqual([{ value_cents: "500" }]);
    } finally { await f.close(); }
  });
});
