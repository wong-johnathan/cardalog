import { expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { CatalogueReader } from "../../src/server/catalogue/service";

type Count = { total: number; unicode_fallback: boolean }[];
function deferred() {
  let resolve!: (value: Count) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<Count>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function database() {
  const counts: ReturnType<typeof deferred>[] = [];
  const query = vi.fn(async (sql: string) => {
    if (!sql.startsWith("SELECT count(*)")) return [];
    const pending = deferred(); counts.push(pending); return pending.promise;
  });
  return { db: { $queryRawUnsafe: query } as unknown as ConstructorParameters<typeof CatalogueReader>[0], query, counts };
}
const result = [{ total: 17, unicode_fallback: false }];

it("shares only simultaneous identical public counts per database, never page rows or completed results", async () => {
  const f = database();
  const first = new CatalogueReader(f.db, true).browse({ sort: "name" });
  const second = new CatalogueReader(f.db, true).browse({ sort: "name_desc", page: 2 });
  expect(f.counts).toHaveLength(1);
  expect(f.query.mock.calls.filter(([sql]) => !sql.startsWith("SELECT count(*)"))).toHaveLength(2);
  f.counts[0]!.resolve(result);
  expect((await Promise.all([first, second])).map(r => r.total)).toEqual([17, 17]);
  const fresh = new CatalogueReader(f.db, true).browse();
  expect(f.counts).toHaveLength(2);
  f.counts[1]!.resolve([{ total: 18, unicode_fallback: false }]);
  expect((await fresh).total).toBe(18);
});

it("isolates databases and filter parameters; fixture-off never joins the pending counts", async () => {
  const a = database(), b = database();
  const requests = [new CatalogueReader(a.db, true).browse({ q: "a" }), new CatalogueReader(a.db, true).browse({ q: "b" }), new CatalogueReader(b.db, true).browse({ q: "a" })];
  expect(a.counts).toHaveLength(2); expect(b.counts).toHaveLength(1);
  expect((await new CatalogueReader(a.db, false).browse()).total).toBe(0);
  for (const pending of [...a.counts, ...b.counts]) pending.resolve(result);
  await Promise.all(requests);
});

it("propagates failures without retries and removes rejected counts for the next real read", async () => {
  const f = database(), reader = new CatalogueReader(f.db, true);
  const responses = Promise.allSettled([reader.browse(), reader.browse()]);
  expect(f.counts).toHaveLength(1);
  f.counts[0]!.reject(new Error("COUNT_FAILURE"));
  expect((await responses).map(r => r.status)).toEqual(["rejected", "rejected"]);
  const next = reader.browse();
  expect(f.counts).toHaveLength(2);
  f.counts[1]!.resolve(result); await next;
});

it("bounds retained pending keys at 32 without serializing distinct queries", async () => {
  const f = database(), reader = new CatalogueReader(f.db, true);
  const requests = Array.from({ length: 33 }, (_, n) => reader.browse({ q: `key-${n}` }));
  requests.push(reader.browse({ q: "key-0" }), reader.browse({ q: "key-32" }));
  // First 32 keys can coalesce. The overflow key executes, but is not retained.
  expect(f.counts).toHaveLength(34);
  for (const pending of f.counts) pending.resolve(result);
  await Promise.all(requests);
});
