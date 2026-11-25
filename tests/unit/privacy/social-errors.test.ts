import { afterEach, beforeEach, expect, test, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { handleMessagesRequest } from "../../../src/server/messages/http";
import { handleModerationRequest } from "../../../src/server/moderation/http";
import { handleTrustRequest } from "../../../src/server/trust/http";

beforeEach(() => vi.stubEnv("CARDALOG_TRUSTED_ORIGIN", "https://cardalog.test"));
afterEach(() => vi.unstubAllEnvs());

// Deliberate dependency faults, not a claimed real DB outage.
test.each(["messages", "reports", "references"] as const)("%s failure never serializes or logs error content/cause", async (kind) => {
  const sentinel = "CONFIDENTIAL_FAILURE_BODY_REPORT_REFERENCE";
  const cause: Record<string, unknown> = { body: sentinel, reason: sentinel, reference_text: sentinel };
  cause.self = cause;
  const failure = Object.assign(new Error(sentinel, { cause }), { ...cause });
  const resolve = async () => { throw failure; };
  const lines: unknown[][] = [];
  const spies = (["log", "info", "warn", "error", "debug"] as const).map((level) => vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { lines.push(args); }));
  try {
    const request = new Request("https://cardalog.test/api/test", { method: "POST", headers: { origin: "https://cardalog.test", "content-type": "application/json" }, body: JSON.stringify(cause, (key, value) => key === "self" ? undefined : value) });
    const response = kind === "messages" ? await handleMessagesRequest(request, "SEND", { resolve })
      : kind === "reports" ? await handleModerationRequest(request, "REPORT", { resolve })
        : await handleTrustRequest(request, "REFERENCE", { resolve });
    expect(response.status).toBe(503);
    expect(await response.text()).toBe('{"ok":false,"error":{"code":"UNAVAILABLE"}}');
    expect(JSON.stringify([...response.headers])).not.toContain(sentinel);
    expect(lines).toEqual([]);
  } finally { spies.forEach((spy) => spy.mockRestore()); }
});
