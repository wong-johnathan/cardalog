import { expect, test, vi } from "vitest";
import { randomUUID } from "node:crypto";
vi.mock("server-only", () => ({}));
import { authFixture, serviceOn, PASSWORD, toTransactionalQueryable } from "../auth/fixture";
import { SharingReader } from "../../../src/server/sharing/service";
import { ExportService } from "../../../src/server/exports/service";
import { handleSharingRead, handleSharingUpdate } from "../../../src/server/sharing/http";
import { handleExportRequest } from "../../../src/server/exports/http";
import { CSRF_COOKIE_NAME, CSRF_HEADER_NAME, generateCsrfToken } from "../../../src/server/auth/csrf";
import { SESSION_COOKIE_NAME } from "../../../src/server/auth/cookie";

test("restricted LOGIN guarded opt-ins enforce verification/CSRF and anonymous reads cannot reuse revoked access", async () => {
  const f = await authFixture();
  try {
    await f.db.c.query(`GRANT SELECT ON "Variant","Printing","Card" TO "${f.role}"`);
    const service = serviceOn(f);
    const user = await service.register({ provider: "password", email: `${randomUUID()}@example.invalid`, password: PASSWORD, display_name: "Public Name" }, { command: "register.v1", idempotencyKey: randomUUID() });
    const csrf = generateCsrfToken();
    const mutate = (profile_public: boolean, inventory_public: boolean, headers: Record<string, string> = {}) => handleSharingUpdate(new Request("http://localhost/api/sharing", {
      method: "PUT", headers: { host: "localhost:31234", origin: "http://localhost:31234", "content-type": "application/json",
        cookie: `${SESSION_COOKIE_NAME}=${user.session_token}; ${CSRF_COOKIE_NAME}=${csrf}`, [CSRF_HEADER_NAME]: csrf, ...headers },
      body: JSON.stringify({ preferred_game: null, profile_public, inventory_public }),
    }), service);
    const q = toTransactionalQueryable(f.b);
    const reader = new SharingReader(q);
    const read = (surface: string) => handleSharingRead(new Request(`http://localhost/api/sharing?subject_id=${user.user_id}&surface=${surface}`), () => reader);
    expect((await read("profile")).status).toBe(404);
    expect((await mutate(true, true)).status).toBe(403);
    expect((await f.db.c.query('SELECT profile_public,inventory_public FROM "ShareSetting" WHERE user_id=$1', [user.user_id])).rows).toEqual([{ profile_public: false, inventory_public: false }]);
    await service.verifyEmail(user.verify_token);
    expect((await mutate(true, true, { [CSRF_HEADER_NAME]: "wrong" })).status).toBe(403);
    for (const profile of [false, true]) for (const inventory of [false, true]) {
      expect((await mutate(profile, inventory)).status).toBe(200);
      const response = await read("profile");
      expect(response.status).toBe(profile ? 200 : 404);
      expect(response.headers.get("x-robots-tag")).toContain("noindex");
      if (profile) expect((await response.json()).data).toEqual({ display_name: "Public Name", contacts: {} });
      expect((await read("inventory")).status).toBe(inventory ? 200 : 404);
      const exportResponse = await handleExportRequest(new Request(`http://localhost/api/export/csv?subject_id=${user.user_id}`), "csv", async () => new ExportService(q, null));
      expect(exportResponse.status).toBe(inventory ? 200 : 404);
      expect(exportResponse.headers.get("cache-control")).toContain("no-store");
    }
    expect((await mutate(false, false)).status).toBe(200);
    expect((await read("profile")).status).toBe(404);
    expect((await read("inventory")).status).toBe(404);
    await service.logout(user.session_token);
    expect((await mutate(true, true)).status).toBe(401);
    // Ordinary runtime has no access to subject-private retention, including
    // when it is the operator flag holder. No privacy role was provisioned.
    await expect(f.b.query('SELECT * FROM "RetainedEvidence"')).rejects.toThrow();
    await expect(f.b.query('SELECT * FROM "ReadableRetainedEvidence"')).rejects.toThrow();
  } finally { await f.close(); }
});
