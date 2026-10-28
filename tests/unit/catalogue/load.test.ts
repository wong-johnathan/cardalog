import { beforeEach, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const browse = vi.fn();
vi.mock("../../../src/server/catalogue/runtime", () => ({
  getCatalogueReader: () => ({ browse }),
}));

import { loadAllBrowse } from "../../../src/components/catalogue/load";

beforeEach(() => browse.mockReset());

it("loads every stable catalogue page for sets and sitemap instead of truncating at 100", async () => {
  const makeRows = (start: number, count: number) => Array.from({ length: count }, (_, index) => ({ id: `card-${start + index}` }));
  browse
    .mockResolvedValueOnce({ rows: makeRows(0, 100), total: 205, mode: "fixture", notice: "fixture" })
    .mockResolvedValueOnce({ rows: makeRows(100, 100), total: 205, mode: "fixture", notice: "fixture" })
    .mockResolvedValueOnce({ rows: makeRows(200, 5), total: 205, mode: "fixture", notice: "fixture" });

  const result = await loadAllBrowse({ game: "ALL" });

  expect(result).toMatchObject({ ok: true, data: { total: 205, mode: "fixture", notice: "fixture" } });
  if (!result.ok) throw new Error("expected successful aggregate");
  expect(result.data.rows).toHaveLength(205);
  expect(result.data.rows.at(-1)?.id).toBe("card-204");
  expect(browse.mock.calls).toEqual([
    [{ game: "ALL", page: "1", page_size: "100" }],
    [{ game: "ALL", page: "2", page_size: "100" }],
    [{ game: "ALL", page: "3", page_size: "100" }],
  ]);
});

it("fails the aggregate honestly if a later catalogue page is unavailable", async () => {
  browse
    .mockResolvedValueOnce({ rows: [{ id: "card-0" }], total: 101, mode: "fixture", notice: "fixture" })
    .mockRejectedValueOnce(new Error("database unavailable"));

  await expect(loadAllBrowse({ game: "ALL" })).resolves.toEqual({ ok: false, code: "UNAVAILABLE" });
});
