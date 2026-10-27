import { expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { ingestionFixture } from "./fixture";
import { prepareFixturePage } from "../../../src/server/ingestion/adapter";
import { CatalogueReader } from "../../../src/server/catalogue/service";
import { catalogueFixtures } from "../../../fixtures/catalogue/corpus";

it("reads ingested public fixture projections through a restricted Prisma login without private joins", async () => {
  const f = await ingestionFixture();
  try {
    await f.apply(prepareFixturePage(catalogueFixtures.filter(r => r.game === "MTG"), "read:0", null));
    const reader = new CatalogueReader(f.runtime, true);
    const browse = await reader.browse({ game: "MTG" });
    expect(browse).toMatchObject({ mode: "fixture", production_coverage: "UNMEASURED" });
    const id = (await f.c.query('SELECT id FROM "Variant" ORDER BY id LIMIT 1')).rows[0]!.id;
    const detail = await reader.detail(id);
    expect(detail.id).toBe(id);
    expect(detail).not.toHaveProperty("acquisition_cost_cents");
    // Reader/model use UTC calendar days; HTTP accepts instants and normalizes.
    expect((await reader.history(id, "2026-01-01", "2026-01-02")).days).toHaveLength(2);
    expect(await new CatalogueReader(f.runtime).browse()).toMatchObject({ mode: "unavailable" });
  } finally { await f.close(); }
});
