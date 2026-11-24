import { describe, expect, test, vi } from "vitest";
import { handleDealsRequest } from "../../../src/server/deals/http";
import { handleMessagesRequest } from "../../../src/server/messages/http";
import { handleModerationRequest } from "../../../src/server/moderation/http";
import { handlePhotosRequest } from "../../../src/server/photos/http";
import { handleTrustRequest } from "../../../src/server/trust/http";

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

describe("F3 mutation same-origin authority", () => {
  test.each(adapters)("$name accepts the actual Host port when the framework URL omits it", async ({ run }) => {
    const resolve = vi.fn<Resolve>(async () => { throw new Error("CONTROL_AFTER_ORIGIN"); });
    const response = await run(mutation({ host: "localhost:3123", origin: "http://localhost:3123", "sec-fetch-site": "same-origin" }), resolve);

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ ok: false, error: { code: "UNAVAILABLE" } });
    expect(resolve).toHaveBeenCalledOnce();
  });

  test.each(adapters)("$name preserves the no-Host Request fallback", async ({ run }) => {
    const resolve = vi.fn<Resolve>(async () => { throw new Error("CONTROL_AFTER_ORIGIN"); });
    const response = await run(mutation({ origin: "http://localhost", "sec-fetch-site": "same-origin" }), resolve);

    expect(response.status).toBe(503);
    expect(resolve).toHaveBeenCalledOnce();
  });

  test.each(adapters)("$name rejects hostile or malformed authority before resolution", async ({ run }) => {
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
  });
});
