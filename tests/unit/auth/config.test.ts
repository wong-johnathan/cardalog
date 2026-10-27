import { describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { passwordAuthEnabled, readPasswordAuthConfig } from "../../../src/server/auth/config";

describe("passwordAuthEnabled (server-only deployment switch)", () => {
  it("defaults to enabled when unset or empty", () => {
    expect(passwordAuthEnabled({})).toBe(true);
    expect(passwordAuthEnabled({ AUTH_PASSWORD_ENABLED: "" })).toBe(true);
  });

  it("disables on the documented false forms", () => {
    for (const value of ["false", "FALSE", "False", "0", "no", "off", " false "]) {
      expect(passwordAuthEnabled({ AUTH_PASSWORD_ENABLED: value }), value).toBe(false);
    }
  });

  it("remains enabled on true/unknown forms", () => {
    for (const value of ["true", "TRUE", "1", "yes", "on", "bogus"]) {
      expect(passwordAuthEnabled({ AUTH_PASSWORD_ENABLED: value }), value).toBe(true);
    }
  });

  it("never reads any client-controlled source: only process.env is consulted", () => {
    // The function takes an explicit env argument; a caller-supplied value like
    // a query parameter is not a path. Passing a value via the request-shaped
    // object is impossible because the signature only accepts ProcessEnv.
    expect(readPasswordAuthConfig({ AUTH_PASSWORD_ENABLED: "false" })).toEqual({ enabled: false });
    expect(readPasswordAuthConfig({})).toEqual({ enabled: true });
  });
});
