import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { handleMessagesRequest } from "../../../src/server/messages/http";
vi.mock("server-only", () => ({}));

beforeEach(() => vi.stubEnv("CARDALOG_TRUSTED_ORIGIN", "https://cardalog.test"));
afterEach(() => vi.unstubAllEnvs());

test.each([
  [{ meta: { code: "42501", message: "FORBIDDEN" } }, 403, "FORBIDDEN"],
  [{ meta: { driverAdapterError: { cause: { originalCode: "42501", originalMessage: "FORBIDDEN" } } } }, 403, "FORBIDDEN"],
  [{ meta: { code: "42501", message: "permission denied for table Session" } }, 503, "UNAVAILABLE"],
  [{ meta: { code: "99999", message: "FORBIDDEN" } }, 503, "UNAVAILABLE"],
  [new Error("FORBIDDEN body private SQL text"), 503, "UNAVAILABLE"],
  [null, 503, "UNAVAILABLE"],
])("maps only exact guard domain denials, case=%j", async (error, status, code) => {
  const response = await handleMessagesRequest(new Request("https://cardalog.test/api/messages/send", { method: "POST", headers: { origin: "https://cardalog.test" } }), "SEND", { resolve: async () => { throw error; } });
  expect(response.status).toBe(status);
  expect(await response.json()).toEqual({ ok: false, error: { code } });
});
