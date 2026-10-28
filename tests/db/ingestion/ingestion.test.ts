import { describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { ingestionFixture } from "./fixture";
import { prepareFixturePage } from "../../../src/server/ingestion/adapter";
import { catalogueFixtures } from "../../../fixtures/catalogue/corpus";
import { seed } from "../schema/fixtures";
const rows = catalogueFixtures.filter(r => r.game === "MTG");
const page = () => prepareFixturePage(rows, "page:00/+opaque", null);
describe("guarded fixture ingestion", () => {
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
      await expect(f.apply(page(), t)).rejects.toThrow(/FORBIDDEN/);
      await expect(f.apply(page(), f.c, transferLease)).rejects.toThrow(/FORBIDDEN/);
      const enter = "SELECT enter_worker_v1('Complete.v1','auto-transfer.v1',$1,$2,$3,$4,$5,$6,$7,'x',repeat('a',64),$8)";
      const args = [transferLease.job_id, transferLease.run_id, transferLease.fence, ids.reservation, ids.seller, ids.buyer, ids.variant, ids.receipt];
      await expect(f.c.query(enter, args)).rejects.toThrow(/FORBIDDEN/);
      await expect(t.query(enter, [f.lease.job_id, f.lease.run_id, f.lease.fence, ...args.slice(3)])).rejects.toThrow(/FORBIDDEN/);
      await t.query("BEGIN"); await t.query(enter, args);
      await expect(t.query("SELECT seal_ingestion_v1($1)", [ids.receipt])).rejects.toThrow(/FORBIDDEN/); await t.query("ROLLBACK");
      await expect(t.query("SELECT record_ingestion_failure_v1($1,$2,$3,'TRANSPORT','attempt-1')", [f.lease.job_id, f.lease.run_id, f.lease.fence])).rejects.toThrow(/FORBIDDEN/);
      await expect(f.c.query("SELECT seal_ingestion_v1($1)", [transferLease.job_id])).rejects.toThrow();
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
