import { expect, it, vi } from "vitest";
import { TcgcsvScheduler } from "../../../src/worker/ingestion/tcgcsv-scheduler";
import type { TcgcsvGame, TcgcsvRow } from "../../../src/worker/ingestion/tcgcsv-adapter";

const SNAPSHOT = "2026-12-01T08:00:00.000Z";
const NEXT_SNAPSHOT = "2026-12-02T08:00:00.000Z";
const GROUP = { id: "101", name: "Authored mock set" };
const UUID_JOB = "00000000-0000-4000-8000-000000000001";
const UUID_RUN = "00000000-0000-4000-8000-000000000002";
const RECEIPT = "00000000-0000-4000-8000-000000000003";

function rowsFor(count: number): TcgcsvRow[] {
  return Array.from({ length: count }, (_, index) => ({
    product_id: String(index + 1),
    group_id: GROUP.id,
    name: `Authored mock card ${index + 1}`,
    set_name: GROUP.name,
    collector_number: String(index + 1),
    attributes: { rarity: "COMMON" },
    finish: "NORMAL",
    market_price_cents: index ? "123" : null,
  }));
}

type Page = {
  game: TcgcsvGame;
  snapshot_version: string;
  cursor: string;
  previous_cursor: string | null;
  rows: TcgcsvRow[];
};
type FakeJob = {
  id: string; run_id: string; fence: string;
  cursor: string | null; snapshot_version: string | null;
  status: "RUNNING"; leaseUntil: number;
};

function harness(games: TcgcsvGame[], authoredRows = rowsFor(3)) {
  let clock = Date.parse("2026-12-02T09:00:00Z");
  let stamp = SNAPSHOT;
  let rows = authoredRows;
  let failBeforePage = 0;
  let loseAckAtPage = 0;
  let calls = 0;
  const approvals = new Set(games);
  const pages: Page[] = [];
  const jobs = new Map<string, FakeJob>();
  const events: { game: TcgcsvGame; code: string; skipped?: number }[] = [];
  const provider = {
    lastUpdated: vi.fn(async () => stamp),
    groups: vi.fn(async (game: TcgcsvGame) => { void game; return [GROUP]; }),
    fetchGroup: vi.fn(async (game: TcgcsvGame, group: typeof GROUP) => {
      void game; void group;
      return { rows, skipped: 0 };
    }),
  };
  const db = { query: vi.fn(async (sql: string, values?: unknown[]) => {
    if (sql.includes('FROM "ProviderApproval"')) {
      if (values) {
        const game = values[0] as TcgcsvGame;
        return { rows: approvals.has(game) ? [{ game }] : [] };
      }
      return { rows: [...approvals].map(game => ({ game })) };
    }
    if (sql.includes('FROM "WorkerJob"')) {
      const job = jobs.get(values![0] as string);
      if (!job) return { rows: [] };
      const { leaseUntil, ...record } = job;
      return { rows: [{ ...record, expired: leaseUntil <= clock }] };
    }
    if (sql.includes("claim_job_v1") || sql.includes("takeover_job_v1") || sql.includes("renew_job_v1")) {
      const partition = values![0] as string;
      let job = jobs.get(partition);
      if (sql.includes("claim_job_v1")) {
        if (job) throw new Error("duplicate fake job");
        job = { id: UUID_JOB, run_id: UUID_RUN, fence: "1", status: "RUNNING", cursor: null, snapshot_version: null, leaseUntil: clock + 60_000 };
        jobs.set(partition, job);
      } else if (sql.includes("takeover_job_v1")) {
        if (!job || job.leaseUntil > clock) throw new Error("fake lease not expired");
        job.fence = String(Number(job.fence) + 1);
      } else if (!job || job.run_id !== values![1] || job.fence !== values![2] || job.leaseUntil <= clock) {
        throw new Error("invalid fake lease");
      }
      job!.leaseUntil = clock + 60_000;
      return { rows: [{ job_id: job!.id, run_id: job!.run_id, fence: job!.fence }] };
    }
    if (sql.includes("ingest_tcgcsv_page_v1")) {
      calls++;
      if (calls === failBeforePage) throw new Error("simulated failed write");
      const page = JSON.parse(values![3] as string) as Page;
      expect(approvals.has(page.game)).toBe(true);
      const job = jobs.get(`TCGCSV:${page.game}`)!;
      expect(job.leaseUntil).toBeGreaterThan(clock);
      expect(values!.slice(0, 3)).toEqual([job.id, job.run_id, job.fence]);
      expect(page.previous_cursor).toBe(job.cursor);
      expect(page.rows.length).toBeLessThanOrEqual(100);
      job.cursor = page.cursor;
      job.snapshot_version = page.snapshot_version;
      pages.push(page);
      if (calls === loseAckAtPage) throw new Error("simulated lost receipt ACK after commit");
      return { rows: [{ result: { receipt_id: RECEIPT } }] };
    }
    if (sql.includes("record_ingestion_failure_v1")) return { rows: [{ record_ingestion_failure_v1: RECEIPT }] };
    throw new Error("unexpected query");
  }) };
  const newScheduler = () => new TcgcsvScheduler(db, provider, { now: () => clock, onEvent: event => events.push(event) });
  return {
    db, approvals, provider, jobs, pages, events, newScheduler,
    advance: (ms: number) => { clock += ms; },
    setStamp: (snapshot: string) => { stamp = snapshot; },
    setRows: (replacement: TcgcsvRow[]) => { rows = replacement; },
    failBefore: (page: number) => { failBeforePage = page; },
    lostAck: (page: number) => { loseAckAtPage = page; },
  };
}

it("fails closed with no DB approvals, including unavailable approval table", async () => {
  const h = harness([]);
  expect(await h.newScheduler().tick()).toEqual({ active: false, progressed: false });
  expect(h.provider.lastUpdated).not.toHaveBeenCalled();
  expect(h.provider.groups).not.toHaveBeenCalled();
  expect(h.provider.fetchGroup).not.toHaveBeenCalled();
  expect(h.pages).toHaveLength(0);
  h.db.query.mockRejectedValueOnce(new Error("approval table unavailable"));
  await expect(h.newScheduler().tick()).rejects.toThrow();
  expect(h.provider.lastUpdated).not.toHaveBeenCalled();
});

it("only approved games sync, every page has a receipt chain and completed snapshots are checked hourly", async () => {
  const h = harness(["MTG", "LORCANA"], rowsFor(105));
  const worker = h.newScheduler();
  expect(await worker.tick()).toEqual({ active: true, progressed: true });
  expect(h.pages.map(page => [page.game, page.rows.length])).toEqual([
    ["MTG", 100], ["MTG", 5], ["LORCANA", 100], ["LORCANA", 5],
  ]);
  expect(h.pages[0]!.cursor).toMatch(/^P:20261201T080000000Z:101:100:/);
  expect(h.pages[1]!.cursor).toMatch(/^G:20261201T080000000Z:101:/);
  expect(h.pages[1]!.previous_cursor).toBe(h.pages[0]!.cursor);
  expect(h.pages[0]!.rows[0]!.market_price_cents).toBeNull();
  expect(h.provider.fetchGroup.mock.calls.map(([game]) => game)).toEqual(["MTG", "LORCANA"]);
  expect(await worker.tick()).toEqual({ active: true, progressed: false });
  expect(h.pages.slice(-2).map(page => [page.game, page.cursor, page.rows.length])).toEqual([
    ["MTG", "DONE:20261201T080000000Z", 0],
    ["LORCANA", "DONE:20261201T080000000Z", 0],
  ]);
  const checked = h.provider.lastUpdated.mock.calls.length;
  h.advance(59 * 60_000);
  await worker.tick();
  expect(h.provider.lastUpdated).toHaveBeenCalledTimes(checked);
  h.advance(60_000);
  await worker.tick();
  expect(h.provider.lastUpdated).toHaveBeenCalledTimes(checked + 1);
  expect(h.pages).toHaveLength(6);
  expect(h.provider.fetchGroup).toHaveBeenCalledTimes(2);
  h.setStamp(NEXT_SNAPSHOT);
  h.advance(60 * 60_000);
  await worker.tick();
  expect(h.pages.slice(-4).map(p => p.snapshot_version)).toEqual(Array(4).fill(NEXT_SNAPSHOT));
  expect(h.pages[6]!.previous_cursor).toBe("DONE:20261201T080000000Z");
  expect(h.pages[6]!.rows[0]!.product_id).toBe("1");
});

it("resumes a partial group at the DB-authenticated offset using a new fence", async () => {
  const h = harness(["POKEMON"], rowsFor(203));
  h.failBefore(2);
  const worker = h.newScheduler();
  await worker.tick();
  expect(h.pages.map(page => page.rows.length)).toEqual([100]);
  const partial = h.pages[0]!.cursor;
  const restarted = h.newScheduler();
  // No takeover before the existing process's lease expires.
  await restarted.tick();
  expect(h.pages).toHaveLength(1);
  h.advance(61_000);
  await restarted.tick();
  expect(h.pages.map(page => page.rows.length)).toEqual([100, 100, 3]);
  expect(h.pages[1]!.previous_cursor).toBe(partial);
  expect(h.pages[1]!.rows[0]!.product_id).toBe("101");
  expect(h.pages[2]!.rows[0]!.product_id).toBe("201");
  expect(h.jobs.get("TCGCSV:POKEMON")!.fence).toBe("2");
});

it("lost ACK cannot duplicate committed rows after restart", async () => {
  const h = harness(["MTG"], rowsFor(101));
  h.lostAck(2);
  await h.newScheduler().tick();
  expect(h.pages).toHaveLength(2);
  expect(h.pages[1]!.cursor).toMatch(/^G:/);
  h.advance(60_001);
  await h.newScheduler().tick();
  expect(h.pages).toHaveLength(3);
  expect(h.pages[2]!.rows).toEqual([]);
  expect(h.pages[2]!.cursor).toMatch(/^DONE:/);
  expect(h.provider.fetchGroup).toHaveBeenCalledTimes(1);
});

it("refuses to resume a silently changed normalized group after a failed page", async () => {
  const h = harness(["MTG"], rowsFor(105));
  h.failBefore(2);
  await h.newScheduler().tick();
  const changed = rowsFor(105);
  changed[104] = { ...changed[104]!, market_price_cents: "9999" };
  h.setRows(changed);
  h.advance(61_000);
  await h.newScheduler().tick();
  expect(h.pages).toHaveLength(1);
  expect(h.events.at(-1)).toMatchObject({ game: "MTG", code: "TCGCSV_GROUP_ROWS_CHANGED" });
});

it("source changes during group retrieval do not attach newer prices to older snapshot", async () => {
  const h = harness(["RIFTBOUND"]);
  const original = h.provider.fetchGroup.getMockImplementation()!;
  h.provider.fetchGroup.mockImplementationOnce(async (game, group) => {
    const result = await original(game, group);
    h.setStamp(NEXT_SNAPSHOT);
    return result;
  });
  const worker = h.newScheduler();
  await worker.tick();
  expect(h.pages).toHaveLength(0);
  expect(h.events.at(-1)).toMatchObject({ game: "RIFTBOUND", code: "TCGCSV_SNAPSHOT_CHANGED" });
  h.advance(5_000);
  await worker.tick();
  expect(h.pages).toHaveLength(1);
  expect(h.pages[0]!.snapshot_version).toBe(NEXT_SNAPSHOT);
});

it("a failed source partition backs off independently while another game proceeds", async () => {
  const h = harness(["MTG", "LORCANA"]);
  h.provider.fetchGroup.mockRejectedValueOnce(new Error("arbitrary private transport error"));
  const worker = h.newScheduler();
  await worker.tick();
  expect(h.pages.map(p => p.game)).toEqual(["LORCANA"]);
  expect(h.events[0]).toEqual({ game: "MTG", code: "TCGCSV_SYNC_FAILED" });
  h.advance(10_000);
  await worker.tick();
  expect(h.pages[1]!.cursor).toMatch(/^DONE:/);
  expect(h.provider.fetchGroup).toHaveBeenCalledTimes(2);
  h.advance(50_000);
  await worker.tick();
  expect(h.pages[2]!.game).toBe("MTG");
});

it("revocation after initial source stamp prevents group requests and writes", async () => {
  const h = harness(["LORCANA"]);
  h.provider.lastUpdated.mockImplementationOnce(async () => {
    h.approvals.clear();
    return SNAPSHOT;
  });
  await h.newScheduler().tick();
  expect(h.pages).toHaveLength(0);
  expect(h.provider.groups).not.toHaveBeenCalled();
  expect(h.provider.fetchGroup).not.toHaveBeenCalled();
  expect(h.events.at(-1)).toMatchObject({ code: "TCGCSV_APPROVAL_REVOKED" });
});

it("traverses a valid empty group without inventing real records", async () => {
  const h = harness(["LORCANA"], []);
  const worker = h.newScheduler();
  await worker.tick();
  await worker.tick();
  expect(h.pages).toHaveLength(2);
  expect(h.pages[0]!.cursor).toMatch(/^G:/);
  expect(h.pages[1]!.cursor).toMatch(/^DONE:/);
  expect(h.pages.every(page => page.rows.length === 0)).toBe(true);
});
