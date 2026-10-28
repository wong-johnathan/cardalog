import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { ingestionFixture } from "./fixture";
import { prepareFixturePage } from "../../../src/server/ingestion/adapter";
import { CatalogueReader } from "../../../src/server/catalogue/service";
import { catalogueFixtures } from "../../../fixtures/catalogue/corpus";
import { handleCatalogueRequest, type CatalogueAction } from "../../../src/server/catalogue/http";
import { seed } from "../schema/fixtures";

const sentinels = {
  owner: "PRIVATE_OWNER_SENTINEL", cost: "987654321", lot: "PRIVATE_LOT_SENTINEL",
  acquisition: "PRIVATE_ACQUISITION_SENTINEL", ledger: "PRIVATE_LEDGER_SENTINEL", finance: "PRIVATE_FINANCE_SENTINEL",
};
const privateKey = /(?:^|_)(?:owner|user_id|seller_id|buyer_id|cost|lot|lots|acquired|acquisition|ledger|finance|financial|private_history)(?:_|$)|(?:Cost|Lot|Acquisition|Ledger|Finance|Financial)/;
function assertPublic(value: unknown): void {
  if (typeof value === "string" || typeof value === "number") {
    for (const sentinel of Object.values(sentinels)) expect(String(value)).not.toContain(sentinel);
  } else if (Array.isArray(value)) value.forEach(assertPublic);
  else if (value !== null && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      expect(key, `private payload key: ${key}`).not.toMatch(privateKey);
      for (const sentinel of Object.values(sentinels)) expect(key).not.toContain(sentinel);
      assertPublic(child);
    }
  }
}

it("detects nested private keys and renamed sentinel values, including inside arrays", () => {
  for (const key of ["owner_id", "unit_cost_cents", "lot_id", "acquired_at", "acquisition_cost_cents", "ledger_entries", "financial_history"]) {
    expect(() => assertPublic({ rows: [{ safe: { [key]: "redacted" } }] })).toThrow();
  }
  for (const value of Object.values(sentinels)) expect(() => assertPublic({ rows: [{ safe: value }] })).toThrow();
});

it("reads ingested public fixture projections through a restricted Prisma login without private joins", async () => {
  const f = await ingestionFixture();
  try {
    const page = prepareFixturePage(catalogueFixtures.filter(r => r.game === "MTG"), "read:0", null);
    await f.apply(page);
    await f.apply({ ...page, cursor: "read:1", previous_cursor: page.cursor, observed_at: "2026-01-03T00:00:00Z", rows: page.rows.map(r => ({ ...r, price_cents: "500" })) });
    const reader = new CatalogueReader(f.runtime, true);
    const browse = await reader.browse({ game: "MTG" });
    expect(browse).toMatchObject({ mode: "fixture", production_coverage: "UNMEASURED" });
    const id = (await f.c.query('SELECT id FROM "Variant" ORDER BY id LIMIT 1')).rows[0]!.id;
    const detail = await reader.detail(id);
    expect(detail.id).toBe(id);

    // Reader/model use UTC calendar days; HTTP accepts instants and normalizes.
    expect((await reader.history(id, "2026-01-01", "2026-01-02")).days).toHaveLength(2);
    expect(await new CatalogueReader(f.runtime).browse()).toMatchObject({ mode: "unavailable" });
    const ids = await seed(f.db.c);
    // Migrator-only private history on the SAME public variant, not an empty or
    // unrelated holding. Runtime roles retain all admission/read restrictions.
    const lot = randomUUID(), ledger = randomUUID();
    const privateAttributes = { owner_id: sentinels.owner, unit_cost_cents: sentinels.cost, lot_id: sentinels.lot, acquisition: sentinels.acquisition, ledger: sentinels.ledger, finance: sentinels.finance };
    await f.db.c.query('ALTER TABLE "Lot" DISABLE TRIGGER guard_admit');
    await f.db.c.query('ALTER TABLE "LedgerEntry" DISABLE TRIGGER guard_admit');
    await f.db.c.query('ALTER TABLE "Card" DISABLE TRIGGER guard_admit');
    try {
      await f.db.c.query('INSERT INTO "Lot"(id,user_id,variant_id,condition,quantity,unit_cost_cents,cost_provenance,acquired_at,fifo_tie_id) VALUES($1,$2,$3,\'NM\',1,$4,\'RECORDED\',\'2020-02-03T04:05:06Z\',$1)', [lot, ids.seller, id, sentinels.cost]);
      await f.db.c.query('INSERT INTO "LedgerEntry"(id,user_id,kind,variant_id,condition,quantity,proceeds_cents,cost_cents,gross_cents,evidence) VALUES($1,$2,\'SALE\',$3,\'NM\',1,987654322,$4,1,$5)', [ledger, ids.seller, id, sentinels.cost, JSON.stringify(privateAttributes)]);
      await f.db.c.query('UPDATE "Card" SET gameplay_fields=gameplay_fields||$1::jsonb WHERE id=(SELECT card_id FROM "Printing" WHERE id=(SELECT printing_id FROM "Variant" WHERE id=$2))', [JSON.stringify(privateAttributes), id]);
    } finally {
      for (const table of ["Lot", "LedgerEntry", "Card"]) await f.db.c.query(`ALTER TABLE "${table}" ENABLE TRIGGER guard_admit`);
    }
    expect((await f.db.c.query('SELECT unit_cost_cents::text FROM "Lot" WHERE id=$1 AND variant_id=$2', [lot, id])).rows).toEqual([{ unit_cost_cents: sentinels.cost }]);
    expect((await f.db.c.query('SELECT evidence FROM "LedgerEntry" WHERE id=$1 AND variant_id=$2', [ledger, id])).rows).toEqual([{ evidence: privateAttributes }]);
    const privateValues = [...Object.values(sentinels), ids.seller, ids.buyer, ids.lot, lot, ledger, "2020-02-03T04:05:06"];
    const actions: [CatalogueAction, string][] = [
      ["BROWSE", "/api/catalogue?game=MTG"],
      ["DETAIL", `/api/catalogue/cards/${id}`],
      ["HISTORY", `/api/catalogue/cards/${id}/history?from=2026-01-01T00:00:00Z&to=2026-01-03T00:00:00Z`],
      ["MOVERS", "/api/catalogue/movers?from=2026-01-01T00:00:00Z&to=2026-01-03T00:00:00Z"],
      ["SET", `/api/catalogue/sets/${encodeURIComponent(`MTG:${page.rows[0]!.set_code}`)}`],
    ];
    for (const [action, path] of actions) {
      const response = await handleCatalogueRequest(new Request(`http://localhost${path}`), action, () => reader);
      expect(response.status, action).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      const serialized = await response.text();
      for (const value of privateValues) expect(serialized, action).not.toContain(value);
      const payload = JSON.parse(serialized);
      expect(payload.ok, action).toBe(true);
      assertPublic(payload);
      // Positive content controls prevent an empty/error response from passing.
      if (action === "BROWSE") expect(payload.data.rows).toHaveLength(3);
      if (action === "DETAIL") expect(payload.data).toMatchObject({ id, reference: { value: { amount_cents: "500" } } });
      if (action === "HISTORY") expect(payload.data.days.flatMap((day: { points: unknown[] }) => day.points)).toHaveLength(2);
      if (action === "MOVERS") expect(payload.data.rows).toHaveLength(3);
      if (action === "SET") expect(payload.data).toMatchObject({ targets: expect.any(Array), owned_scope: "NOT_REQUESTED", completion: { owned_targets: 0 } });
    }
    await expect(reader.detail(page.rows[0]!.source_id)).rejects.toThrow();
  } finally { await f.close(); }
});
