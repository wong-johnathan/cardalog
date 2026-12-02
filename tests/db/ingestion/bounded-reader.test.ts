import { expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { ingestionFixture } from "./fixture";
import { prepareFixturePage } from "../../../src/server/ingestion/adapter";
import { catalogueFixtures } from "../../../fixtures/catalogue/corpus";
import { CatalogueReader } from "../../../src/server/catalogue/service";
import { browseCatalogue } from "../../../src/server/catalogue/projection";

it("bounded SQL browse/detail matches the existing projection, including empty pages and literal search", async () => {
  const f = await ingestionFixture();
  try {
    const page = prepareFixturePage(catalogueFixtures.filter(r => r.game === "MTG"), "bounded:0", null);
    await f.apply(page);
    const statements: { sql: string; count: number }[] = [];
    const db = new Proxy(f.runtime, { get(target, property) {
      if (property === "$queryRawUnsafe") return async <T>(sql: string, ...args: unknown[]): Promise<T> => {
        const result = await target.$queryRawUnsafe<T>(sql, ...args);
        statements.push({ sql, count: Array.isArray(result) ? result.length : 1 });
        return result;
      };
      const member = Reflect.get(target, property);
      return typeof member === 'function' ? member.bind(target) : member;
    } });
    const reader = new CatalogueReader(db, true);
    // Read the actual database UUIDs, not the provider ids, through a migrator-only oracle.
    const records = (await f.db.c.query(`SELECT v.id,p.card_id,p.id printing_id,c.game_code game,c.name,p.set_code,p.collector_number,v.language,v.finish,p.is_promo,to_char(p.release_date,'YYYY-MM-DD') release_date,s.source,s.source_id,c.gameplay_fields attributes,p.faces FROM "Variant" v JOIN "Printing" p ON p.id=v.printing_id JOIN "Card" c ON c.id=p.card_id JOIN "SourceIdentity" s ON s.target_kind='VARIANT' AND s.target_id=v.id AND s.game_code=c.game_code WHERE s.source='SYNTHETIC:v1'`)).rows;
    for (const sort of ["name", "name_desc", "relevance", "release_desc", "collector_number"]) {
      for (const predicate of [{}, { q: "fixture" }, { q: "%_\\'" }, { finish: "NORMAL" }, { color: "R" }, { set: "absent" }, { game: "POKEMON", color: "R" }]) {
        for (const page of [1, 2, 99]) {
          const query = { ...predicate, sort, page, page_size: 1 };
          const actual = await reader.browse(query);
          expect(actual).toMatchObject(browseCatalogue(records, query));
        }
      }
    }
    expect(statements.length).toBeGreaterThan(0);
    expect(statements.every(s => /\bLIMIT\b/i.test(s.sql) || /\bcount\(/i.test(s.sql))).toBe(true);
    expect(statements.every(s => s.count <= 1)).toBe(true);
    statements.length = 0;
    const id = records[0]!.id;
    expect((await reader.detail(id)).id).toBe(id);
    expect(statements[0]!.sql).toContain('v.id=$1::uuid');
    expect(statements[0]!.count).toBe(1);
    statements.length = 0;
    expect(await new CatalogueReader(db).browse()).toMatchObject({ mode: "unavailable", rows: [], total: 0 });
    expect(statements).toHaveLength(1);
    expect(statements[0]?.sql).toContain('FROM "ProviderApproval"');
    // Preserve full JS case/UTF-16 ordering rather than silently substituting
    // PostgreSQL C/locale semantics. This rare path is explicitly NOT bounded.
    await f.db.c.query('ALTER TABLE "Card" DISABLE TRIGGER guard_admit');
    try {
      // All three finish/printing rows share ONE gameplay Card. Update the
      // oracle for every variant, not just one stale copy of that Card.
      const card = records[0]!.card_id;
      for (const name of ['Éclair', '\uE000', '😀']) {
        await f.db.c.query('UPDATE "Card" SET name=$1 WHERE id=$2', [name, card]);
        for (const record of records) if (record.card_id === card) record.name = name;
        for (const input of [{q:'é'}, {sort:'name'}, {sort:'name_desc'}]) {
          expect(await reader.browse(input)).toMatchObject(browseCatalogue(records, input));
        }
      }
    } finally { await f.db.c.query('ALTER TABLE "Card" ENABLE TRIGGER guard_admit'); }
  } finally { await f.close(); }
});
