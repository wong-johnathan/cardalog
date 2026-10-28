import { describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { privateNoStoreHeaders, withNoStore, publicCacheControl } from "../../../src/server/privacy/cache";

describe("cache isolation", () => {
  it("private no-store header is fixed", () => {
    expect(privateNoStoreHeaders()).toEqual({ "Cache-Control": "private, no-store" });
  });

  it("withNoStore forces private no-store over any base", () => {
    const merged = withNoStore({ "Cache-Control": "public, max-age=3600" });
    expect(merged["Cache-Control"]).toBe("private, no-store");
  });

  it("public cache control only for public inputs", () => {
    expect(publicCacheControl(3600)).toEqual({ "Cache-Control": "public, max-age=3600" });
    expect(publicCacheControl(60, 120)).toEqual({ "Cache-Control": "public, max-age=60, stale-while-revalidate=120" });
  });
});
