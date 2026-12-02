import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { TcgcsvPageSchema, type TcgcsvGame, type TcgcsvGroup, type TcgcsvRow } from "./tcgcsv-adapter.js";
import type { IngestionDatabase, IngestionLease } from "./worker.js";

const GAME_ORDER = ["MTG", "POKEMON", "LORCANA", "RIFTBOUND"] as const;
const gameSchema = z.enum(GAME_ORDER);
const leaseSchema = z.strictObject({ job_id: z.uuid(), run_id: z.uuid(), fence: z.string().regex(/^[1-9][0-9]*$/) });
const jobSchema = z.strictObject({
  id: z.uuid(), run_id: z.uuid(), fence: z.string().regex(/^[1-9][0-9]*$/), cursor: z.string().nullable(),
  snapshot_version: z.string().nullable(), expired: z.boolean(), status: z.string(),
});

type Job = z.infer<typeof jobSchema>;
type GroupCache = { snapshot: string; hash: string; groups: TcgcsvGroup[] };
type Checkpoint =
  | { kind: "DONE"; stamp: string }
  | { kind: "GROUP"; stamp: string; group: string; groupsHash: string }
  | { kind: "PAGE"; stamp: string; group: string; offset: number; groupsHash: string; rowsHash: string };

type GameState = {
  lease: IngestionLease | null;
  groups: GroupCache | null;
  failures: number;
  nextAt: number;
};
type Outcome = "PROGRESS" | "DONE" | "WAITING" | "STALE";

export interface TcgcsvProvider {
  lastUpdated(): Promise<string>;
  groups(game: TcgcsvGame): Promise<TcgcsvGroup[]>;
  fetchGroup(game: TcgcsvGame, group: TcgcsvGroup): Promise<{ rows: TcgcsvRow[]; skipped: number }>;
}

export type TcgcsvSchedulerOptions = {
  now?: () => number;
  pollIntervalMs?: number;
  onEvent?: (event: { game: TcgcsvGame; code: string; skipped?: number }) => void;
};

const PAGE_SIZE = 100;
const POLL_MS = 60 * 60 * 1000;
const LEASE_WAIT_MS = 5000;
const APPROVAL_PREDICATE = `source='TCGCSV' AND enabled AND approved_at <= clock_timestamp()`;

function partition(game: TcgcsvGame) { return `TCGCSV:${game}`; }
function snapshotStamp(snapshot: string) {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(snapshot) || new Date(snapshot).toISOString() !== snapshot) {
    throw new Error("TCGCSV_INVALID_SNAPSHOT");
  }
  return snapshot.replaceAll("-", "").replaceAll(":", "").replace(".", "");
}

function checkpoint(cursor: string): Checkpoint {
  const done = /^DONE:(\d{8}T\d{9}Z)$/.exec(cursor);
  if (done) return { kind: "DONE", stamp: done[1]! };
  const group = /^G:(\d{8}T\d{9}Z):([1-9]\d{0,15}):([0-9a-f]{16})$/.exec(cursor);
  if (group) return { kind: "GROUP", stamp: group[1]!, group: group[2]!, groupsHash: group[3]! };
  const page = /^P:(\d{8}T\d{9}Z):([1-9]\d{0,15}):([1-9]\d{0,7}):([0-9a-f]{16}):([0-9a-f]{16})$/.exec(cursor);
  if (page) return { kind: "PAGE", stamp: page[1]!, group: page[2]!, offset: Number(page[3]), groupsHash: page[4]!, rowsHash: page[5]! };
  throw new Error("TCGCSV_INVALID_CHECKPOINT");
}

// Stable hashes pin the group list and exact normalized rows for same-snapshot
// resume. If the provider silently changes the result at an unchanged source
// timestamp, don't advance a numeric offset over a different row set.
function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16);
}

async function readApprovedGames(db: IngestionDatabase): Promise<TcgcsvGame[]> {
  const result = await db.query(`SELECT game_code::text game FROM "ProviderApproval" WHERE ${APPROVAL_PREDICATE}`);
  const games = new Set(result.rows.map(row => gameSchema.parse(row.game)));
  return GAME_ORDER.filter(game => games.has(game));
}

async function requireApproval(db: IngestionDatabase, game: TcgcsvGame) {
  const result = await db.query(`SELECT game_code::text game FROM "ProviderApproval" WHERE ${APPROVAL_PREDICATE} AND game_code=$1::"GameCode"`, [game]);
  if (result.rows.length !== 1 || result.rows[0]?.game !== game) throw new Error("TCGCSV_APPROVAL_REVOKED");
}

async function readJob(db: IngestionDatabase, game: TcgcsvGame): Promise<Job | null> {
  const result = await db.query(`SELECT id,run_id,fence::text,cursor,snapshot_version,status,lease_until<=clock_timestamp() expired FROM "WorkerJob" WHERE kind='ingestion' AND source=$1`, [partition(game)]);
  if (result.rows.length > 1) throw new Error("TCGCSV_INVALID_JOB");
  if (!result.rows.length) return null;
  const row = jobSchema.parse(result.rows[0]);
  if (row.status !== "RUNNING") throw new Error("TCGCSV_INVALID_JOB");
  if ((row.cursor === null) !== (row.snapshot_version === null)) throw new Error("TCGCSV_INVALID_CHECKPOINT");
  if (row.cursor && checkpoint(row.cursor).stamp !== snapshotStamp(row.snapshot_version!)) throw new Error("TCGCSV_INVALID_CHECKPOINT");
  return row;
}

function ownsLease(row: Job, lease: IngestionLease | null) {
  return lease !== null && row.id === lease.job_id && row.run_id === lease.run_id && row.fence === lease.fence;
}

async function leaseFor(db: IngestionDatabase, game: TcgcsvGame, state: GameState, expectedCursor: string | null) {
  const row = await readJob(db, game);
  if ((row?.cursor ?? null) !== expectedCursor) throw new Error("TCGCSV_CHECKPOINT_CHANGED");
  const source = partition(game);
  let result;
  if (!row) {
    result = await db.query("SELECT job_id,run_id,fence::text FROM claim_job_v1('ingestion',$1,60)", [source]);
  } else if (row.expired) {
    result = await db.query("SELECT job_id,run_id,fence::text FROM takeover_job_v1('ingestion',$1,60)", [source]);
  } else if (ownsLease(row, state.lease)) {
    result = await db.query("SELECT job_id,run_id,fence::text FROM renew_job_v1('ingestion',$1,$2::uuid,$3::bigint,60)", [source, state.lease!.run_id, state.lease!.fence]);
  } else {
    throw new Error("TCGCSV_LEASE_BUSY");
  }
  const proof = leaseSchema.parse(result.rows[0]);
  if (row && proof.job_id !== row.id) throw new Error("TCGCSV_INVALID_LEASE");
  state.lease = proof;
  return proof;
}

async function assertCurrentSnapshot(db: IngestionDatabase, provider: TcgcsvProvider, game: TcgcsvGame, snapshot: string) {
  // Approval is checked before provider requests, not only by the write
  // function. Revocation at commit is independently enforced in the database.
  await requireApproval(db, game);
  if (await provider.lastUpdated() !== snapshot) throw new Error("TCGCSV_SNAPSHOT_CHANGED");
}

async function groupsFor(db: IngestionDatabase, provider: TcgcsvProvider, game: TcgcsvGame, state: GameState, snapshot: string) {
  if (state.groups?.snapshot === snapshot) return state.groups;
  await assertCurrentSnapshot(db, provider, game, snapshot);
  const groups = (await provider.groups(game)).slice().sort((a, b) => Number(a.id) - Number(b.id));
  if (!groups.length || groups.some(group => !/^[1-9]\d{0,15}$/.test(group.id) || !Number.isSafeInteger(Number(group.id))) || new Set(groups.map(group => group.id)).size !== groups.length) {
    throw new Error("TCGCSV_INVALID_GROUPS");
  }
  await assertCurrentSnapshot(db, provider, game, snapshot);
  state.groups = { snapshot, groups, hash: digest(groups) };
  return state.groups;
}

async function commitPage(
  db: IngestionDatabase,
  provider: TcgcsvProvider,
  game: TcgcsvGame,
  state: GameState,
  snapshot: string,
  previous: string | null,
  cursor: string,
  rows: TcgcsvRow[],
) {
  // A group may take many bounded pages. Verify the provider publication stamp
  // for every commit and renew/take over only the exact database checkpoint.
  await assertCurrentSnapshot(db, provider, game, snapshot);
  const proof = await leaseFor(db, game, state, previous);
  const page = TcgcsvPageSchema.parse({
    source: "TCGCSV", game, cursor, previous_cursor: previous,
    observed_at: snapshot, snapshot_version: snapshot,
    mapping_version: "tcgcsv-v1", code_version: "TCGCSV-v1", rows,
  });
  const result = await db.query("SELECT ingest_tcgcsv_page_v1($1::uuid,$2::uuid,$3::bigint,$4::jsonb) result", [proof.job_id, proof.run_id, proof.fence, JSON.stringify(page)]);
  // The mutation receipt and checkpoint are written atomically by the
  // guarded function. A lost ACK is resolved by reading the DB next tick.
  const receipt = z.object({ receipt_id: z.uuid() }).safeParse(result.rows[0]?.result);
  if (!receipt.success) throw new Error("TCGCSV_INVALID_RECEIPT");
}

async function syncGroup(
  db: IngestionDatabase,
  provider: TcgcsvProvider,
  game: TcgcsvGame,
  state: GameState,
  snapshot: string,
  onEvent: NonNullable<TcgcsvSchedulerOptions["onEvent"]>,
  shouldStop: () => boolean,
): Promise<Outcome> {
  const stamp = snapshotStamp(snapshot);
  const job = await readJob(db, game);
  const previousVersion = job?.snapshot_version ?? null;
  const current = job?.cursor ? checkpoint(job.cursor) : null;
  if (previousVersion && previousVersion > snapshot) return "STALE";
  const sameSnapshot = previousVersion === snapshot;
  if (sameSnapshot && current?.kind === "DONE") return "DONE";
  if (job && !job.expired && !ownsLease(job, state.lease)) return "WAITING";

  const groupList = await groupsFor(db, provider, game, state, snapshot);
  let groupIndex = 0;
  let offset = 0;
  if (sameSnapshot && current && current.kind !== "DONE") {
    if (current.groupsHash !== groupList.hash) throw new Error("TCGCSV_GROUP_LIST_CHANGED");
    groupIndex = groupList.groups.findIndex(group => group.id === current.group);
    if (groupIndex < 0) throw new Error("TCGCSV_GROUP_LIST_CHANGED");
    if (current.kind === "GROUP") groupIndex++;
    else offset = current.offset;
  }

  if (shouldStop()) return "WAITING";
  if (groupIndex === groupList.groups.length) {
    await commitPage(db, provider, game, state, snapshot, job?.cursor ?? null, `DONE:${stamp}`, []);
    onEvent({ game, code: "TCGCSV_SNAPSHOT_COMPLETE" });
    return "DONE";
  }

  const group = groupList.groups[groupIndex]!;
  await assertCurrentSnapshot(db, provider, game, snapshot);
  const { rows, skipped } = await provider.fetchGroup(game, group);
  await assertCurrentSnapshot(db, provider, game, snapshot);
  const rowsHash = digest(rows);
  if (offset && (current?.kind !== "PAGE" || current.rowsHash !== rowsHash || offset >= rows.length)) {
    throw new Error("TCGCSV_GROUP_ROWS_CHANGED");
  }

  let previous = job?.cursor ?? null;
  // An empty but valid group advances so a non-singles set cannot wedge the
  // partition. The final empty DONE page is distinct and proves traversal.
  do {
    if (shouldStop()) return "WAITING";
    const pageRows = rows.slice(offset, offset + PAGE_SIZE);
    const end = offset + pageRows.length;
    const cursor = end === rows.length
      ? `G:${stamp}:${group.id}:${groupList.hash}`
      : `P:${stamp}:${group.id}:${end}:${groupList.hash}:${rowsHash}`;
    await commitPage(db, provider, game, state, snapshot, previous, cursor, pageRows);
    previous = cursor;
    offset = end;
  } while (offset < rows.length);

  if (skipped > 0) onEvent({ game, code: "TCGCSV_GROUP_ROWS_SKIPPED", skipped });
  return "PROGRESS";
}

function retryWait(failures: number) {
  return Math.min(POLL_MS, 60_000 * 2 ** Math.min(6, Math.max(0, failures - 1)));
}

const safeFailureCodes = new Set([
  "TCGCSV_SNAPSHOT_CHANGED", "TCGCSV_INVALID_SNAPSHOT", "TCGCSV_INVALID_CHECKPOINT", "TCGCSV_INVALID_JOB",
  "TCGCSV_INVALID_GROUPS", "TCGCSV_GROUP_LIST_CHANGED", "TCGCSV_GROUP_ROWS_CHANGED", "TCGCSV_LEASE_BUSY",
  "TCGCSV_CHECKPOINT_CHANGED", "TCGCSV_INVALID_LEASE", "TCGCSV_INVALID_RECEIPT", "TCGCSV_APPROVAL_REVOKED",
]);

export class TcgcsvScheduler {
  private readonly states = new Map<TcgcsvGame, GameState>();
  private readonly now: () => number;
  private readonly pollIntervalMs: number;
  private readonly onEvent: NonNullable<TcgcsvSchedulerOptions["onEvent"]>;

  constructor(private readonly db: IngestionDatabase, private readonly provider: TcgcsvProvider, options: TcgcsvSchedulerOptions = {}) {
    this.now = options.now ?? Date.now;
    this.pollIntervalMs = options.pollIntervalMs ?? POLL_MS;
    if (!Number.isSafeInteger(this.pollIntervalMs) || this.pollIntervalMs < LEASE_WAIT_MS) throw new Error("TCGCSV_INVALID_POLL_INTERVAL");
    this.onEvent = options.onEvent ?? (() => {});
  }

  private async failure(game: TcgcsvGame, state: GameState, error: unknown) {
    const message = error instanceof Error ? error.message : "";
    // Publication changes/competing workers are expected deferrals, not source
    // failures. The next tick rereads the authoritative checkpoint/version.
    if (message === "TCGCSV_SNAPSHOT_CHANGED" || message === "TCGCSV_LEASE_BUSY" || message === "TCGCSV_CHECKPOINT_CHANGED") {
      state.groups = null;
      state.nextAt = this.now() + LEASE_WAIT_MS;
    } else {
      state.failures++;
      state.nextAt = this.now() + retryWait(state.failures);
      if (message === "TCGCSV_APPROVAL_REVOKED") {
        this.states.delete(game);
      } else {
        // Failure receipts are best effort (the call itself rejects an expired
        // or replaced lease and enforces its retry cap). Never write directly.
        const proof = state.lease;
        if (proof) {
          try {
            await this.db.query("SELECT record_ingestion_failure_v1($1::uuid,$2::uuid,$3::bigint,'TRANSPORT',$4)", [proof.job_id, proof.run_id, proof.fence, randomUUID()]);
          } catch { /* Expired/revoked or exhausted lease; no false receipt. */ }
        }
      }
    }
    this.onEvent({ game, code: safeFailureCodes.has(message) ? message : "TCGCSV_SYNC_FAILED" });
  }

  // One bounded group per approved game per tick; an MTG group failure cannot
  // prevent Lorcana/Pokémon/Riftbound from progressing. An unavailable approval
  // table fails closed, with no HTTP requests made.
  async tick(shouldStop: () => boolean = () => false): Promise<{ active: boolean; progressed: boolean }> {
    const games = await readApprovedGames(this.db);
    for (const game of this.states.keys()) if (!games.includes(game)) this.states.delete(game);
    const due: { game: TcgcsvGame; state: GameState }[] = [];
    for (const game of games) {
      let state = this.states.get(game);
      if (!state) {
        state = { lease: null, groups: null, failures: 0, nextAt: 0 };
        this.states.set(game, state);
      }
      if (state.nextAt <= this.now()) due.push({ game, state });
    }
    if (!due.length || shouldStop()) return { active: games.length > 0, progressed: false };

    let snapshot: string;
    try {
      // At least one currently enabled source approval was read from the DB
      // before this request. No demo or environment flag enables HTTP.
      snapshot = await this.provider.lastUpdated();
      snapshotStamp(snapshot);
      if (Date.parse(snapshot) > this.now()) throw new Error("TCGCSV_INVALID_SNAPSHOT");
    } catch (error) {
      for (const item of due) await this.failure(item.game, item.state, error);
      return { active: games.length > 0, progressed: false };
    }

    let progressed = false;
    for (const { game, state } of due) {
      if (shouldStop()) break;
      try {
        const outcome = await syncGroup(this.db, this.provider, game, state, snapshot, this.onEvent, shouldStop);
        state.failures = 0;
        if (outcome === "PROGRESS") {
          progressed = true;
          state.nextAt = this.now();
        } else {
          state.nextAt = this.now() + (outcome === "WAITING" ? LEASE_WAIT_MS : this.pollIntervalMs);
        }
      } catch (error) {
        await this.failure(game, state, error);
      }
    }
    return { active: games.length > 0, progressed };
  }
}
