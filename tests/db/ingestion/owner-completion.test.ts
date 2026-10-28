import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { ingestionFixture } from "./fixture";
import { seed } from "../schema/fixtures";
import { catalogueFixtures } from "../../../fixtures/catalogue/corpus";
import { prepareFixturePage } from "../../../src/server/ingestion/adapter";
import { CatalogueReader } from "../../../src/server/catalogue/service";
import { OwnerCompletionReader, handleOwnerCompletionRequest } from "../../../src/server/catalogue/owner-completion";
import { resolveInventoryActor } from "../../../src/server/inventory/runtime";
import { hashOpaqueToken } from "../../../src/server/auth/token";
import { handleCatalogueRequest, type CatalogueAction } from "../../../src/server/catalogue/http";
import { GET } from "../../../app/api/catalogue/sets/[identity]/owner-completion/route";
import { getCatalogueDb } from "../../../src/server/catalogue/runtime";

it("isolates session-owned completion, preserves public bytes and applies the existing finish/promo model", async () => {
  const f = await ingestionFixture();
  const previousDb = process.env.DATABASE_URL, previousMode = process.env.CATALOGUE_MODE;
  try {
    const page = prepareFixturePage(catalogueFixtures.filter(r => r.game === "MTG"), "owner:0", null);
    page.observed_at = new Date().toISOString();
    await f.apply(page);
    for (const game of ["POKEMON", "GA", "RIFTBOUND", "LORCANA"] as const) {
      const other = prepareFixturePage(catalogueFixtures.filter(r => r.game === game), `owner:${game}`, null);
      other.observed_at = page.observed_at;
      const lease = (await f.c.query("SELECT * FROM claim_job_v1('ingestion',$1,60)", [`SYNTHETIC:v1:${game}`])).rows[0];
      await f.apply(other, f.c, lease);
    }
    const ids = await seed(f.db.c);
    await f.db.c.query(`GRANT SELECT ON "User","Session","Lot" TO "${f.role}"`);
    const publicReader = new CatalogueReader(f.runtime, true);
    const records = (await publicReader.browse({ game: "MTG" })).rows;
    const normal = records.find(r => r.finish === "NORMAL" && !r.is_promo)!;
    const foil = records.find(r => r.finish === "FOIL")!;
    const promo = records.find(r => r.is_promo)!;
    const identity = "MTG:DEMO-MTG";
    const base = `http://localhost/api/catalogue/sets/${encodeURIComponent(identity)}/owner-completion`;
    const actions: [CatalogueAction, string][] = [
      ["BROWSE", "/api/catalogue?game=MTG"], ["SET", "/api/catalogue/sets/MTG%3ADEMO-MTG"], ["DETAIL", `/api/catalogue/cards/${normal.id}`],
    ];
    const publicBytes = () => Promise.all(actions.map(async ([action, path]) => (await handleCatalogueRequest(new Request(`http://localhost${path}`), action, () => publicReader)).text()));
    const before = await publicBytes();
    const tokens = ["owner-overlay-fixture", "stranger-overlay-fixture"];
    const sessions = [randomUUID(), randomUUID()];
    const lots = [randomUUID(), randomUUID(), randomUUID()];
    // Migrator-only synthetic setup; runtime reads cannot bypass admission.
    for (const table of ["Session", "Lot"]) await f.db.c.query(`ALTER TABLE "${table}" DISABLE TRIGGER guard_admit`);
    try {
      for (const [i, user] of [ids.seller, ids.buyer].entries()) await f.db.c.query('INSERT INTO "Session" VALUES ($1,$2,$3,now()+interval \'1 hour\',NULL)', [sessions[i], user, hashOpaqueToken(tokens[i]!)]);
      for (const [i, variant] of [normal.id, foil.id, promo.id].entries()) await f.db.c.query('INSERT INTO "Lot"(id,user_id,variant_id,condition,quantity,unit_cost_cents,cost_provenance,acquired_at,fifo_tie_id) VALUES($1,$2,$3,\'NM\',7,987654321,\'RECORDED\',\'2020-02-03\',$1)', [lots[i], ids.seller, variant]);
    } finally { for (const table of ["Session", "Lot"]) await f.db.c.query(`ALTER TABLE "${table}" ENABLE TRIGGER guard_admit`); }
    expect(await publicBytes()).toEqual(before);
    const resolve = async (req: Request) => {
      const actor = await resolveInventoryActor(f.runtime, req);
      return actor ? new OwnerCompletionReader(f.runtime, actor, true) : null;
    };
    const request = (token?: string, query = "", method = "GET") => new Request(base + query, { method, headers: token ? { cookie: `cardalog_session=${token}` } : {} });
    const read = (req: Request) => handleOwnerCompletionRequest(req, resolve);
    const owner = await read(request(tokens[0], "?mode=ALL_FINISHES&include_promos=true"));
    expect(owner.status).toBe(200);
    for (const response of [owner, await read(request()), await read(request(tokens[1], `?owner_id=${ids.seller}`))]) {
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(response.headers.get("vary")).toBe("Cookie");
      expect(response.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    }
    const serialized = await owner.text();
    const data = JSON.parse(serialized).data;
    expect(data).toMatchObject({ identity, denominator: 3, owned_eligible_variants: 3, owned_targets: 3, missing_count: 0, reason: null, scope: { mode: "ALL_FINISHES", include_promos: true, language: "en", ownership: "SESSION_OWNER_REMAINING_COPIES" } });
    for (const value of [ids.seller, ids.buyer, ...lots, ...sessions, "987654321", "2020-02-03"]) expect(serialized).not.toContain(value);
    for (const key of ["unit_cost", "lot_id", "finance", "acquired_at", "ledger", "contact", "listing", "reservation"]) expect(serialized).not.toContain(key);
    expect((await (await read(request(tokens[0]))).json()).data).toMatchObject({ denominator: 1, owned_eligible_variants: 2, owned_targets: 1, missing_count: 0 });
    const stranger = (await (await read(request(tokens[1], "?mode=ALL_FINISHES&include_promos=true"))).json()).data;
    expect(stranger).toMatchObject({ denominator: 3, owned_eligible_variants: 0, owned_targets: 0, missing_count: 3, known_missing_subtotal: { amount_cents: "300", currency: "USD" }, missing_price_targets: 0 });
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse(page.observed_at) + 86400001);
    try {
      expect((await (await read(request(tokens[1], "?mode=ALL_FINISHES&include_promos=true"))).json()).data).toMatchObject({
        missing_count: 3, missing_estimate: null, estimate_reason: "MISSING_CURRENT_REFERENCE", missing_price_targets: 3,
        known_missing_subtotal: { amount_cents: "0", currency: "USD" },
      });
    } finally { clock.mockRestore(); }
    // Exercise the exact production GET adapter and restricted login, not just
    // injected handler dependencies. No inventory preview secret is required.
    process.env.DATABASE_URL = f.roleUrl;
    process.env.CATALOGUE_MODE = "fixture";
    await f.db.c.query(`ALTER ROLE "${f.role}" SET search_path TO "${f.db.schema}"`);
    const actualOwner = await GET(request(tokens[0], "?mode=ALL_FINISHES&include_promos=true"));
    expect(actualOwner.status).toBe(200);
    expect((await actualOwner.json()).data).toEqual(data);
    const actualStranger = await GET(request(tokens[1], "?mode=ALL_FINISHES&include_promos=true"));
    expect((await actualStranger.json()).data).toEqual(stranger);
    for (const game of ["POKEMON", "GA", "RIFTBOUND", "LORCANA"]) {
      const response = await GET(new Request(`http://localhost/api/catalogue/sets/${encodeURIComponent(`${game}:DEMO-${game}`)}/owner-completion?mode=ALL_FINISHES&include_promos=true`, { headers: { cookie: `cardalog_session=${tokens[0]}` } }));
      expect(response.status).toBe(200);
      expect((await response.json()).data).toMatchObject({ denominator: 3, owned_eligible_variants: 0, owned_targets: 0, missing_count: 3 });
    }
    expect((await GET(request())).status).toBe(401);
    expect((await GET(request(tokens[1], `?owner_id=${ids.seller}`))).status).toBe(422);
    expect((await read(request())).status).toBe(401);
    expect((await read(request("forged"))).status).toBe(401);
    for (const query of [`?owner_id=${ids.seller}`, `?user_id=${ids.seller}`, "?mode=PRINTINGS&mode=ALL_FINISHES", "?include_promos=1"]) expect((await read(request(tokens[1], query))).status).toBe(422);
    expect((await read(request(tokens[0], "", "POST"))).status).toBe(405);
    expect((await handleOwnerCompletionRequest(new Request(base.replace("DEMO-MTG", "UNKNOWN"), { headers: { cookie: `cardalog_session=${tokens[0]}` } }), resolve)).status).toBe(404);
    const actor = { user_id: ids.seller, session_id: sessions[0]! };
    const unavailable = await new OwnerCompletionReader(f.runtime, actor, false).read(identity);
    expect(unavailable).toMatchObject({ denominator: null, owned_eligible_variants: null, owned_targets: null, missing_count: null, known_missing_subtotal: null, reason: "CATALOGUE_UNAVAILABLE" });
    await f.db.c.query(`REVOKE SELECT ON "Lot" FROM "${f.role}"`);
    try {
      const failure = await GET(request(tokens[0]));
      expect(failure.status).toBe(503);
      expect(failure.headers.get("cache-control")).toBe("private, no-store");
      expect(await failure.json()).toEqual({ ok: false, error: { code: "UNAVAILABLE" } });
    } finally { await f.db.c.query(`GRANT SELECT ON "Lot" TO "${f.role}"`); }
    // Service-level forged identity/session pairing is denied as well.
    await expect(new OwnerCompletionReader(f.runtime, { ...actor, user_id: ids.buyer }, true).read(identity)).rejects.toThrow("FORBIDDEN");
    for (const state of ["revoked", "expired", "disabled"]) {
      const table = state === "disabled" ? "User" : "Session";
      await f.db.c.query(`ALTER TABLE "${table}" DISABLE TRIGGER guard_admit`);
      try {
        if (state === "disabled") await f.db.c.query('UPDATE "User" SET disabled_at=now() WHERE id=$1', [ids.seller]);
        else await f.db.c.query(`UPDATE "Session" SET ${state === "revoked" ? "revoked_at=now()" : "revoked_at=NULL,expires_at=now()-interval '1 second'"} WHERE id=$1`, [sessions[0]]);
      } finally { await f.db.c.query(`ALTER TABLE "${table}" ENABLE TRIGGER guard_admit`); }
      expect((await read(request(tokens[0]))).status).toBe(401);
      await expect(new OwnerCompletionReader(f.runtime, actor, true).read(identity)).rejects.toThrow("FORBIDDEN");
    }
  } finally {
    try { await getCatalogueDb().$disconnect(); } catch { /* runtime may be uninitialized */ }
    if (previousDb === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = previousDb;
    if (previousMode === undefined) delete process.env.CATALOGUE_MODE; else process.env.CATALOGUE_MODE = previousMode;
    await f.close();
  }
});
