import { describe, expect, test, vi } from "vitest";
import { handleDealsRequest } from "../../../src/server/deals/http";
import { handleMessagesRequest } from "../../../src/server/messages/http";
import { handleModerationRequest } from "../../../src/server/moderation/http";
import { handlePhotosRequest } from "../../../src/server/photos/http";
import { handleTrustRequest } from "../../../src/server/trust/http";
import { isSameOriginMutation } from "../../../src/server/http/same-origin";

vi.mock("server-only", () => ({}));

type Resolve = (request: Request) => Promise<never>;
type Adapter = { name: string; run: (request: Request, resolve: Resolve) => Promise<Response> };

const adapters: Adapter[] = [
  { name: "messages", run: (request, resolve) => handleMessagesRequest(request, "SEND", { resolve }) },
  { name: "photos", run: (request, resolve) => handlePhotosRequest(request, "PRESIGN", { resolve }) },
  { name: "trust", run: (request, resolve) => handleTrustRequest(request, "REFERENCE", { resolve }) },
  { name: "moderation", run: (request, resolve) => handleModerationRequest(request, "REPORT", { resolve }) },
  { name: "deals", run: (request, resolve) => handleDealsRequest(request, "RESERVE", { resolve }) },
];

function mutation(headers: Record<string, string>) {
  return new Request("http://localhost/api/test", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: "{}",
  });
}

function mutationAt(url: string, headers: Record<string, string>) {
  return new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: "{}",
  });
}

describe("F3 mutation same-origin authority", () => {
  test.each([
    ["http://cardalog.test", "cardalog.test", "http://cardalog.test/api/test"],
    ["http://cardalog.test", "cardalog.test:80", "https://cardalog.test/api/test"],
    ["https://cardalog.test", "cardalog.test", "http://cardalog.test/api/test"],
    ["https://cardalog.test", "cardalog.test:443", "http://cardalog.test/api/test"],
    ["http://cardalog.test:443", "cardalog.test:443", "http://cardalog.test/api/test"],
    ["https://cardalog.test:80", "cardalog.test:80", "http://cardalog.test/api/test"],
    ["https://cardalog.test:8443", "cardalog.test:8443", "http://cardalog.test/api/test"],
    ["https://127.0.0.1:80", "127.0.0.1:80", "http://127.0.0.1/api/test"],
    ["https://[::1]:80", "[::1]:80", "http://[::1]/api/test"],
  ])("normalizes routing authority using configured scheme: %s / %s", (configured, host, url) => {
    vi.stubEnv("CARDALOG_TRUSTED_ORIGIN", configured);
    const request = mutationAt(url, {
      host,
      origin: configured,
      "sec-fetch-site": "same-origin",
      "x-forwarded-host": "attacker.invalid",
      "x-forwarded-proto": configured.startsWith("https:") ? "http" : "https",
    });

    expect(isSameOriginMutation(request)).toBe(true);
    vi.unstubAllEnvs();
  });

  test.each([
    ["https://cardalog.test", "cardalog.test:80", "https://cardalog.test"],
    ["https://cardalog.test:80", "cardalog.test", "https://cardalog.test:80"],
    ["http://cardalog.test", "cardalog.test:443", "http://cardalog.test"],
    ["http://cardalog.test:443", "cardalog.test", "http://cardalog.test:443"],
    ["https://cardalog.test", "other.test:443", "https://cardalog.test"],
    ["https://cardalog.test", "cardalog.test:443/path", "https://cardalog.test"],
    ["https://cardalog.test", "cardalog.test:443,other.test", "https://cardalog.test"],
    ["https://cardalog.test", "", "https://cardalog.test"],
  ])("rejects wrong or malformed routing authority: %s / %s", (configured, host, origin) => {
    vi.stubEnv("CARDALOG_TRUSTED_ORIGIN", configured);
    expect(isSameOriginMutation(mutation({ host, origin }))).toBe(false);
    vi.unstubAllEnvs();
  });

  test.each([
    ["http://cardalog.test", "http://cardalog.test/api/test"],
    ["https://cardalog.test", "https://cardalog.test/api/test"],
    ["https://cardalog.test:80", "https://cardalog.test:80/api/test"],
    ["https://[::1]:80", "https://[::1]:80/api/test"],
  ])("preserves direct Request fallback without Host: %s", (configured, url) => {
    vi.stubEnv("CARDALOG_TRUSTED_ORIGIN", configured);
    expect(isSameOriginMutation(mutationAt(url, { origin: configured }))).toBe(true);
    vi.unstubAllEnvs();
  });

  test.each(["http://*", "https://*.example.test", "http://one,two"])(
    "rejects unsupported configured authority before direct helper acceptance: %s",
    (configured) => {
      vi.stubEnv("CARDALOG_TRUSTED_ORIGIN", configured);
      expect(isSameOriginMutation(mutationAt(`${configured}/api/test`, {
        origin: configured,
        ...(configured.includes(",") ? {} : { host: new URL(configured).host }),
      }))).toBe(false);
      vi.unstubAllEnvs();
    },
  );

  test.each(adapters)("$name rejects unsupported configured authority before resolution", async ({ run }) => {
    vi.stubEnv("CARDALOG_TRUSTED_ORIGIN", "https://*.example.test");
    const resolve = vi.fn<Resolve>(async () => { throw new Error("MUST_NOT_RESOLVE"); });
    const response = await run(mutationAt("https://*.example.test/api/test", {
      host: "*.example.test",
      origin: "https://*.example.test",
    }), resolve);

    expect(response.status).toBe(403);
    expect(resolve).not.toHaveBeenCalled();
    vi.unstubAllEnvs();
  });

  test.each(adapters)("$name accepts configured HTTPS port 80 before resolution", async ({ run }) => {
    vi.stubEnv("CARDALOG_TRUSTED_ORIGIN", "https://cardalog.test:80");
    const resolve = vi.fn<Resolve>(async () => { throw new Error("CONTROL_AFTER_ORIGIN"); });
    const response = await run(mutationAt("http://cardalog.test/api/test", {
      host: "cardalog.test:80",
      origin: "https://cardalog.test:80",
    }), resolve);

    expect(response.status).toBe(503);
    expect(resolve).toHaveBeenCalledOnce();
    vi.unstubAllEnvs();
  });

  test.each(adapters)("$name accepts the actual Host port when the framework URL omits it", async ({ run }) => {
    vi.stubEnv("CARDALOG_TRUSTED_ORIGIN", "http://localhost:3123");
    const resolve = vi.fn<Resolve>(async () => { throw new Error("CONTROL_AFTER_ORIGIN"); });
    const response = await run(mutation({ host: "localhost:3123", origin: "http://localhost:3123", "sec-fetch-site": "same-origin" }), resolve);

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ ok: false, error: { code: "UNAVAILABLE" } });
    expect(resolve).toHaveBeenCalledOnce();
    vi.unstubAllEnvs();
  });

  test.each(adapters)("$name preserves the no-Host Request fallback", async ({ run }) => {
    vi.stubEnv("CARDALOG_TRUSTED_ORIGIN", "http://localhost");
    const resolve = vi.fn<Resolve>(async () => { throw new Error("CONTROL_AFTER_ORIGIN"); });
    const response = await run(mutation({ origin: "http://localhost", "sec-fetch-site": "same-origin" }), resolve);

    expect(response.status).toBe(503);
    expect(resolve).toHaveBeenCalledOnce();
    vi.unstubAllEnvs();
  });

  test.each(adapters)("$name rejects hostile or malformed authority before resolution", async ({ run }) => {
    vi.stubEnv("CARDALOG_TRUSTED_ORIGIN", "http://localhost:3123");
    for (const headers of [
      { host: "localhost:3123" },
      { host: "", origin: "http://localhost:3123" },
      { host: "localhost:3123", origin: "null" },
      { host: "localhost:3123", origin: "http://localhost:3124" },
      { host: "localhost:3123", origin: "https://localhost:3123" },
      { host: "localhost:3123/path", origin: "http://localhost:3123" },
      { host: "localhost:3123@attacker.invalid", origin: "http://attacker.invalid" },
      { host: "localhost:3123,attacker.invalid", origin: "http://localhost:3123" },
      { host: "localhost:3123\\attacker.invalid", origin: "http://localhost:3123" },
      { host: "localhost:3123", origin: "http://localhost:3123", "sec-fetch-site": "cross-site" },
      { host: "localhost:3123", origin: "https://attacker.invalid", "x-forwarded-host": "attacker.invalid", "x-forwarded-proto": "https" },
    ]) {
      const resolve = vi.fn<Resolve>(async () => { throw new Error("MUST_NOT_RESOLVE"); });
      const response = await run(mutation(headers), resolve);
      expect(response.status, JSON.stringify(headers)).toBe(403);
      expect(await response.json()).toEqual({ ok: false, error: { code: "FORBIDDEN" } });
      expect(resolve, JSON.stringify(headers)).not.toHaveBeenCalled();
    }
    vi.unstubAllEnvs();
  });

  test.each(adapters)("$name ignores a forwarded-protocol-derived Request URL and uses the configured HTTP origin", async ({ run }) => {
    vi.stubEnv("CARDALOG_TRUSTED_ORIGIN", "http://localhost:3123");
    try {
      const resolve = vi.fn<Resolve>(async () => { throw new Error("MUST_NOT_RESOLVE"); });
      const response = await run(mutationAt("https://localhost:3123/api/test", {
        host: "localhost:3123",
        origin: "https://localhost:3123",
        "x-forwarded-proto": "https",
      }), resolve);

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ ok: false, error: { code: "FORBIDDEN" } });
      expect(resolve).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  test.each(adapters)("$name supports an exact configured HTTPS origin without trusting forwarding headers", async ({ run }) => {
    vi.stubEnv("CARDALOG_TRUSTED_ORIGIN", "https://cardalog.test:8443");
    try {
      const resolve = vi.fn<Resolve>(async () => { throw new Error("CONTROL_AFTER_ORIGIN"); });
      const response = await run(mutationAt("http://cardalog.test:8443/api/test", {
        host: "cardalog.test:8443",
        origin: "https://cardalog.test:8443",
        "x-forwarded-proto": "http",
      }), resolve);

      expect(response.status).toBe(503);
      expect(resolve).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  test.each(adapters)("$name fails closed when the trusted origin configuration is missing or invalid", async ({ run }) => {
    for (const configured of [undefined, "", "http://localhost/with-path", "https://user@localhost", "ftp://localhost"]) {
      if (configured === undefined) vi.stubEnv("CARDALOG_TRUSTED_ORIGIN", undefined);
      else vi.stubEnv("CARDALOG_TRUSTED_ORIGIN", configured);
      const resolve = vi.fn<Resolve>(async () => { throw new Error("MUST_NOT_RESOLVE"); });
      const response = await run(mutation({ host: "localhost", origin: "http://localhost" }), resolve);

      expect(response.status, String(configured)).toBe(403);
      expect(resolve, String(configured)).not.toHaveBeenCalled();
      vi.unstubAllEnvs();
    }
  });
});
