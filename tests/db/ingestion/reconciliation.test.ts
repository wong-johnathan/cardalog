import { mkdir, writeFile } from "node:fs/promises";
import { expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { ingestionFixture } from "./fixture";
import { prepareFixturePage } from "../../../src/server/ingestion/adapter";
import { reconcileCorpus } from "../../../src/server/ingestion/reconciliation";
import { catalogueFixtures } from "../../../fixtures/catalogue/corpus";
import { GameSchema } from "../../../src/contracts/common";

it("reconciles all five authored games against exact namespaced expected keys without claiming actual coverage", async () => {
  const f = await ingestionFixture(); try {
    for (const game of GameSchema.options) {
      const proof = game === "MTG" ? f.lease : (await f.c.query("SELECT * FROM claim_job_v1('ingestion',$1,60)", [`SYNTHETIC:v1:${game}`])).rows[0];
      const page = prepareFixturePage(catalogueFixtures.filter(r => r.game === game), "page:0", null);
      await f.apply(page, f.c, proof); await f.apply(page, f.c, proof);
    }
    const verified = (await f.c.query('SELECT game_code game,source,source_id FROM "SourceIdentity"')).rows;
    const quarantined = (await f.c.query('SELECT game_code game,source,source_id FROM "Quarantine"')).rows;
    const report = reconcileCorpus(catalogueFixtures, verified, quarantined, { synthetic: true, revision: "synthetic-catalogue-v1" });
    expect(verified).toHaveLength(15); expect(quarantined).toHaveLength(5);
    for (const row of report) {
      expect(row.fixture_or_audited_manifest).toMatchObject({ expected_count: 4, verified_count: 3, quarantined_count: 1, missing_keys: [], duplicate_expected_keys: 0, unexpected_verified_keys: [] });
      expect(row.full_actual_corpus.expected_count).toBeNull();
    }
    await mkdir(".verification", { recursive: true }); await writeFile(".verification/B7-reconciliation.json", JSON.stringify(report, null, 2));
  } finally { await f.close(); }
});

it("requires separate operator-provisioned replay authority and validates bounded source-scoped quarantine IDs", async () => {
  const f = await ingestionFixture(); try {
    const page = prepareFixturePage(catalogueFixtures.filter(r => r.game === "MTG"), "page:0", null); await f.apply(page);
    const qid = (await f.c.query('SELECT id FROM "Quarantine"')).rows[0]!.id;
    const corrected = { ...page.rows[3]!, language: "en", source_printing_id: page.rows[2]!.source_printing_id };
    const replay = { ...page, cursor: "replay:0", previous_cursor: "page:0", rows: [corrected], replay_ids: [qid] };
    await expect(f.apply(replay)).rejects.toThrow(/FORBIDDEN/);
    await f.db.c.query(`INSERT INTO "${f.db.schema}_guard".command VALUES($1,'IngestReplay.v1','INGESTION',1)`, [f.role]);
    await expect(f.apply({ ...replay, replay_ids: Array(101).fill(qid) })).rejects.toThrow(/FORBIDDEN/);
    const result = await f.apply(replay); expect(await f.apply(replay)).toEqual(result);
    expect((await f.c.query('SELECT count(*)::int n FROM "Variant"')).rows[0]!.n).toBe(4);
    // Original poison evidence is append-only. Replay outcome is a separately
    // scoped receipt bound to the canonical page+quarantine-reference hash.
    expect((await f.c.query('SELECT count(*)::int n FROM "Quarantine"')).rows[0]!.n).toBe(1);
    expect((await f.c.query('SELECT count(*)::int n FROM "MutationReceipt" WHERE command=\'IngestReplay.v1\'')).rows[0]!.n).toBe(1);
  } finally { await f.close(); }
});
