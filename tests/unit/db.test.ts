import { describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { createDatabasePool } from "../../src/server/db";

describe("lazy PostgreSQL connection boundary", () => {
  it("rejects non-PostgreSQL protocols", () => {
    expect(() => createDatabasePool("https://example.invalid/test")).toThrow("PostgreSQL URL required");
  });
  it("does not open a network connection on construction", async () => {
    const pool = createDatabasePool("postgresql://synthetic:synthetic@127.0.0.1:1/cardalog_test");
    expect(pool.totalCount).toBe(0);
    expect(pool.options.max).toBe(10);
    expect(pool.options.connectionTimeoutMillis).toBe(3000);
    await pool.end();
  });
});
