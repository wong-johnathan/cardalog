import { expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { ingestionFixture } from "./fixture";
import { readTcgcsvStatus } from "../../../src/server/ingestion/status";
import { TcgcsvScheduler } from "../../../src/worker/ingestion/tcgcsv-scheduler";
import type { TcgcsvGame, TcgcsvRow } from "../../../src/worker/ingestion/tcgcsv-adapter";
import type { IngestionDatabase } from "../../../src/worker/ingestion/worker";

it("approved TCGCSV scheduler persists isolated guarded checkpoints, resumes under a new fence and appends next-day prices", async () => {
  const fixture = await ingestionFixture();
  try {
    // Authored test metadata; no provider network or production data. Same
    // source product IDs and names across games intentionally exercise stable
    // market-product identity independent of display name or external IDs.
    const group = { id: "12345", name: "Authored Integration Test Set" };
    const first = new Date(Date.now() - 2 * 86_400_000).toISOString();
    const second = new Date(Date.parse(first) + 86_400_000).toISOString();
    let sourceStamp = first;
    let clock = Date.now();
    const provider = {
      lastUpdated: vi.fn(async () => sourceStamp),
      groups: vi.fn(async (game: TcgcsvGame) => { void game; return [group]; }),
      fetchGroup: vi.fn(async (game: TcgcsvGame, _: typeof group) => {
        void _;
        const count = game === "MTG" ? 101 : 2;
        const rows: TcgcsvRow[] = Array.from({ length: count }, (_, index) => ({
          product_id: String(index + 1), group_id: group.id,
          name: "Authored Same Name",
          set_name: group.name,
          collector_number: String(index + 1),
          attributes: { rarity: "COMMON" },
          finish: game === "MTG" ? "NORMAL" : "COLD_FOIL",
          market_price_cents: index === 0 ? null : sourceStamp === first ? "123" : "456",
        }));
        return { rows, skipped: 0 };
      }),
    };

    // The runtime's pre-existing synthetic worker authorization does not
    // permit any TCGCSV network activity or writing.
    const idle = new TcgcsvScheduler(fixture.c, provider, { now: () => clock });
    expect(await idle.tick()).toEqual({ active: false, progressed: false });
    expect(provider.lastUpdated).not.toHaveBeenCalled();
    for (const game of ["MTG", "LORCANA"] as const) {
      await fixture.db.c.query(
        'INSERT INTO "ProviderApproval" (game_code,source,approval_ref,approved_at,enabled) VALUES ($1,\'TCGCSV\',\'Authored disposable test approval\',clock_timestamp(),true)',
        [game],
      );
      await fixture.db.c.query(`INSERT INTO "${fixture.db.schema}_jobs".capability VALUES($1,'ingestion.v1','ingestion',$2)`, [fixture.role, `TCGCSV:${game}`]);
    }

    let firstMtgPage = true;
    const interruptPage: IngestionDatabase = {
      async query(sql, values) {
        if (sql.includes("ingest_tcgcsv_page_v1")) {
          const page = JSON.parse(values![3] as string);
          if (page.game === "MTG" && page.rows.length) {
            if (!firstMtgPage) throw new Error("authored interruption before second page");
            firstMtgPage = false;
          }
        }
        return fixture.c.query(sql, values);
      },
    };
    const logs: string[] = [];
    const worker = new TcgcsvScheduler(interruptPage, provider, { now: () => clock, onEvent: event => logs.push(event.code) });
    await worker.tick();
    const jobRows = async () => (await fixture.c.query(
      'SELECT source,cursor,snapshot_version,fence::text,accepted_count,quarantine_count FROM "WorkerJob" WHERE source LIKE \'TCGCSV:%\' ORDER BY source',
    )).rows;
    const partial = await jobRows();
    expect(partial).toEqual([
      expect.objectContaining({ source: "TCGCSV:LORCANA", cursor: expect.stringMatching(/^G:/), accepted_count: 2, quarantine_count: 0 }),
      expect.objectContaining({ source: "TCGCSV:MTG", cursor: expect.stringMatching(/^P:.*:12345:100:/), accepted_count: 100, quarantine_count: 0 }),
    ]);
    expect(logs).toContain("TCGCSV_SYNC_FAILED");

    // Shorten the original leases via the existing restricted, fenced renew
    // function; never mutate job tables directly to force a test takeover.
    const leaseRows = (await fixture.c.query('SELECT source,run_id,fence::text FROM "WorkerJob" WHERE source LIKE \'TCGCSV:%\'')).rows;
    for (const lease of leaseRows) {
      await fixture.c.query("SELECT * FROM renew_job_v1('ingestion',$1,$2::uuid,$3::bigint,1)", [lease.source, lease.run_id, lease.fence]);
    }
    // Poll the actual DB clock so this test never depends on fake time for
    // lease expiration.
    let expired = false;
    for (let attempt = 0; attempt < 50 && !expired; attempt++) {
      expired = (await fixture.c.query('SELECT bool_and(lease_until<=clock_timestamp()) expired FROM "WorkerJob" WHERE source LIKE \'TCGCSV:%\'')).rows[0]!.expired;
      if (!expired) await new Promise(resolve => setTimeout(resolve, 50));
    }
    expect(expired).toBe(true);

    const restarted = new TcgcsvScheduler(fixture.c, provider, { now: () => clock });
    await restarted.tick();
    await restarted.tick();
    const completed = await jobRows();
    expect(completed).toEqual([
      expect.objectContaining({ source: "TCGCSV:LORCANA", cursor: expect.stringMatching(/^DONE:/), fence: "2", accepted_count: 2, quarantine_count: 0 }),
      expect.objectContaining({ source: "TCGCSV:MTG", cursor: expect.stringMatching(/^DONE:/), fence: "2", accepted_count: 101, quarantine_count: 0 }),
    ]);
    const identityRows = async () => (await fixture.c.query(
      'SELECT game_code,source_id,target_id FROM "SourceIdentity" WHERE source=\'TCGCSV\' AND target_kind=\'VARIANT\' ORDER BY game_code,source_id',
    )).rows;
    const identities = await identityRows();
    expect(identities).toHaveLength(103);
    expect(new Set(identities.map(row => row.target_id)).size).toBe(103);
    expect((await fixture.c.query('SELECT count(*)::int n FROM "Card" WHERE name=\'Authored Same Name\'')).rows[0]!.n).toBe(103);
    expect((await fixture.c.query('SELECT count(*)::int n,count(value_cents)::int quoted FROM "PricePoint" WHERE source=\'TCGCSV\' AND quote_type=\'MARKET\'')).rows[0]).toEqual({ n: 103, quoted: 101 });

    // Advance only the scheduling clock and publish a new authored UTC day.
    // Old observations and stable variant IDs remain, instead of replacing
    // earlier history or generating a new synthetic card.
    sourceStamp = second;
    clock += 60 * 60_000 + 1;
    await restarted.tick();
    await restarted.tick();
    expect(await identityRows()).toEqual(identities);
    expect((await fixture.c.query('SELECT count(*)::int n,count(value_cents)::int quoted FROM "PricePoint" WHERE source=\'TCGCSV\' AND quote_type=\'MARKET\'')).rows[0]).toEqual({ n: 206, quoted: 202 });
    const daily = (await fixture.c.query('SELECT value_cents::text,count(*)::int n FROM "PricePoint" WHERE source=\'TCGCSV\' GROUP BY value_cents ORDER BY value_cents NULLS FIRST')).rows;
    expect(daily).toEqual([{ value_cents: null, n: 4 }, { value_cents: "123", n: 101 }, { value_cents: "456", n: 101 }]);
    await fixture.db.c.query(`GRANT SELECT ON "TCGCSVSyncStatus" TO "${fixture.role}"`);
    const status = await readTcgcsvStatus(fixture.runtime);
    expect(status.find(row => row.game_code === "MTG")).toMatchObject({ state: "COMPLETE", printings: 101, variants: 101, priced_variants: 100, latest_quote: second });
    expect(status.find(row => row.game_code === "LORCANA")).toMatchObject({ state: "COMPLETE", printings: 2, variants: 2, priced_variants: 1 });
    expect(status.find(row => row.game_code === "RIFTBOUND")).toMatchObject({ state: "DISABLED", variants: 0, priced_variants: 0, latest_quote: null });
    const receiptCount = (await fixture.c.query('SELECT count(*)::int n FROM "MutationReceipt"')).rows[0]!.n;
    clock += 60 * 60_000 + 1;
    await restarted.tick();
    expect((await fixture.c.query('SELECT count(*)::int n FROM "MutationReceipt"')).rows[0]!.n).toBe(receiptCount);

    // Operator revocation prevents future network calls even while stale
    // provider capabilities exist. DB admission also checks approval.
    await fixture.db.c.query('UPDATE "ProviderApproval" SET enabled=false');
    const lastUpdatedCalls = provider.lastUpdated.mock.calls.length;
    clock += 60 * 60_000 + 1;
    expect(await restarted.tick()).toEqual({ active: false, progressed: false });
    expect(provider.lastUpdated).toHaveBeenCalledTimes(lastUpdatedCalls);
    expect((await jobRows()).every(row => row.cursor.startsWith("DONE:"))).toBe(true);
  } finally { await fixture.close(); }
});
