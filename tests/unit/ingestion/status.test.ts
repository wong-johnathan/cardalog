import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "../../../src/server/generated/prisma/client";
import { readTcgcsvStatus } from "../../../src/server/ingestion/status";

vi.mock("server-only", () => ({}));

describe("TCGCSV data management status", () => {
  it("shows only game-scoped approved-source progress, preserving unknown prices", async () => {
    const at = "2026-12-02T00:00:00.000Z";
    const empty = { approved_at: at, snapshot_version: null, status: null, cursor: null, started_at: null, completed_at: null, attempted_count: null, accepted_count: null, quarantine_count: null, retried_count: null, last_error: null, lease_until: null };
    const raw = vi.fn()
      .mockResolvedValueOnce([
        { ...empty, game_code: "MTG", enabled: true, cursor: "DONE:2026-12-02", snapshot_version: "2026-12-02", accepted_count: 5, status: "RUNNING" },
        { ...empty, game_code: "POKEMON", enabled: true },
        { ...empty, game_code: "RIFTBOUND", enabled: true, status: "RUNNING", cursor: "group", last_error: "internal sensitive diagnostics" },
      ]).mockResolvedValueOnce([{ game_code: "MTG", variants: 4, printings: 3, priced_variants: 2, latest_quote: at }]);
    const db = { $transaction: async (fn: (tx: { $queryRawUnsafe: typeof raw }) => unknown) => fn({ $queryRawUnsafe: raw }) } as unknown as Pick<PrismaClient, "$transaction">;
    const rows = await readTcgcsvStatus(db);
    expect(rows.map(x => [x.game_code, x.state])).toEqual([
      ["RIFTBOUND", "NEEDS_RETRY"], ["POKEMON", "WAITING"], ["LORCANA", "DISABLED"], ["MTG", "COMPLETE"],
    ]);
    expect(rows.find(row => row.game_code === "MTG")).toMatchObject({ variants: 4, printings: 3, priced_variants: 2, latest_quote: at });
    expect(rows.find(row => row.game_code === "RIFTBOUND")).toMatchObject({ latest_quote: null, last_error: "SYNC_ERROR" });
    expect(raw.mock.calls[0]?.[0]).not.toContain("approval_ref");
    expect(raw.mock.calls[1]?.[0]).toContain("a.enabled");
    expect(raw.mock.calls[1]?.[0]).toContain("x.source='TCGCSV'");
  });
});
