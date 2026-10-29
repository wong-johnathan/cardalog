import { expect, test, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { handleSharingRead, handleSharingUpdate } from "../../src/server/sharing/http";
import { handleExportRequest } from "../../src/server/exports/http";
import type { SharingReader } from "../../src/server/sharing/service";
import type { ExportService } from "../../src/server/exports/service";
import type { AuthService } from "../../src/server/auth/service";

const id = "550e8400-e29b-41d4-a716-446655440000";
const request = (query: string) => new Request(`http://localhost/api/sharing?${query}`);
test("shared read validation/absence/unavailability all remain no-store and noindex without raw errors", async () => {
  const spy = vi.fn(() => ({ inventory: async () => { throw new Error("SQL SECRET"); } } as unknown as SharingReader));
  for (const query of [`subject_id=${id}&surface=inventory&surface=profile`, `subject_id=${id}&surface=finance`]) {
    const response = await handleSharingRead(request(query), spy);
    expect(response.status).toBe(422);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(response.headers.get("x-robots-tag")).toContain("noindex");
  }
  expect(spy).not.toHaveBeenCalled();
  const response = await handleSharingRead(request(`subject_id=${id}&surface=inventory`), spy);
  expect(response.status).toBe(503);
  expect(await response.text()).not.toContain("SECRET");
});
test("decklist rejects unspecified/unsupported format and download includes omissions", async () => {
  const service = { decklist: async () => ({ text: "2 A\n", omissions: [{ variant_id: id, reason: "OTHER_GAME" }], omitted_fields: ["finish"] }) } as unknown as ExportService;
  for (const query of ["game=MTG", "game=MTG&format=vendor", "game=MTG&format=SIMPLE&cost=true"]) {
    expect((await handleExportRequest(request(query), "decklist", async () => service)).status).toBe(422);
  }
  const response = await handleExportRequest(request("game=MTG&format=SIMPLE"), "decklist", async () => service);
  expect(response.headers.get("content-disposition")).toContain("attachment");
  expect(response.headers.get("x-robots-tag")).toContain("noindex");
  expect((await response.json()).omissions).toHaveLength(1);
});
test("sharing mutation rejects cross-site/missing CSRF before invoking auth", async () => {
  const service = { resolveSubject: vi.fn() } as unknown as AuthService;
  const response = await handleSharingUpdate(new Request("http://localhost/api/sharing", { method: "PUT", headers: { origin: "http://evil.test" }, body: "{}" }), service);
  expect(response.status).toBe(403);
  expect(service.resolveSubject).not.toHaveBeenCalled();
});
