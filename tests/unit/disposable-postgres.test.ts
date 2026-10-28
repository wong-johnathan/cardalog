import { describe, expect, it } from "vitest";
import { validateTestEndpoint } from "../../scripts/disposable-postgres.mjs";

describe("explicit disposable PostgreSQL boundary", () => {
  it("requires opt-in, test name and loopback for local instances", () => {
    expect(() => validateTestEndpoint("postgres://u:p@127.0.0.1/a_test", undefined)).toThrow();
    expect(() => validateTestEndpoint("postgres://u:p@127.0.0.1/production", "1")).toThrow();
    expect(() => validateTestEndpoint("https://127.0.0.1/a_test", "1")).toThrow();
    expect(validateTestEndpoint("postgres://u:p@127.0.0.1/a_test", "1").pathname).toBe("/a_test");
  });
});
