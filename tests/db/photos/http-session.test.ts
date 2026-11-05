import { randomUUID } from "node:crypto";
import { expect, test, vi } from "vitest";
import { ListingsService } from "../../../src/server/listings/service";
import { handlePhotosRequest } from "../../../src/server/photos/http";
import { handlePhotoRead } from "../../../src/server/photos/read";
import { jpeg, photosFixture } from "./fixture";

vi.mock("server-only", () => ({}));

const headers = (cookie?: string) => ({
  "content-type": "application/json",
  origin: "https://cardalog.test",
  "sec-fetch-site": "same-origin",
  ...(cookie ? { cookie: `cardalog_test=${cookie}` } : {}),
});

async function json(response: Response) {
  return response.json() as Promise<{ ok: boolean; data?: Record<string, unknown>; error?: { code: string } }>;
}

test("real photo HTTP handlers enforce sessions, opaque transport, mixed finalize/save/reload and private reads", async () => {
  const f = await photosFixture();
  const logs = [vi.spyOn(console, "log"), vi.spyOn(console, "warn"), vi.spyOn(console, "error")];
  try {
    const resolve = async (request: Request) => {
      const token = /cardalog_test=([^;]+)/.exec(request.headers.get("cookie") ?? "")?.[1];
      if (!token) return null;
      const actor = token === "seller" ? { user_id: f.ids.seller, session_id: f.session }
        : token === "buyer" ? (await f.db.c.query<{ user_id: string; session_id: string }>(
          'SELECT user_id,id session_id FROM "Session" WHERE user_id=$1 AND revoked_at IS NULL AND expires_at>clock_timestamp()', [f.ids.buyer])).rows[0]
          : undefined;
      if (!actor) return null;
      const valid = (await f.db.c.query('SELECT 1 FROM "Session" s JOIN "User" u ON u.id=s.user_id WHERE s.id=$1 AND s.user_id=$2 AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp() AND u.disabled_at IS NULL', [actor.session_id, actor.user_id])).rowCount === 1;
      return valid ? (actor.user_id === f.ids.seller ? f.service : f.buyerService) : null;
    };
    const request = (path: string, body: unknown, cookie?: string, method = "POST") => new Request(`https://cardalog.test${path}`, {
      method, headers: headers(cookie), body: JSON.stringify(body),
    });

    const denied = await handlePhotosRequest(request("/api/photos/presign", {}, undefined), "PRESIGN", { resolve });
    expect(denied.status).toBe(401);
    expect(denied.headers.get("cache-control")).toBe("private, no-store");
    expect(denied.headers.get("vary")).toBe("Cookie");

    const firstPreResponse = await handlePhotosRequest(request("/api/photos/presign", {
      listing_id: f.ids.listing, content_type: "image/jpeg", size_bytes: jpeg(8).byteLength, label: "saved", idempotency_key: randomUUID(),
    }, "seller"), "PRESIGN", { resolve });
    expect(firstPreResponse.status).toBe(200);
    const firstPre = (await json(firstPreResponse)).data!;
    await fetch(String(firstPre.upload_url), { method: "PUT", headers: { "content-type": "image/jpeg" }, body: Buffer.from(jpeg(8)) });
    const firstDone = await handlePhotosRequest(request("/api/photos/finalize", {
      listing_id: f.ids.listing, finalize_token: firstPre.finalize_token, idempotency_key: randomUUID(),
    }, "seller"), "FINALIZE", { resolve });
    expect(firstDone.status).toBe(200);

    const secondPreResponse = await handlePhotosRequest(request("/api/photos/presign", {
      listing_id: f.ids.listing, content_type: "image/jpeg", size_bytes: jpeg(9).byteLength, label: "new", idempotency_key: randomUUID(),
    }, "seller"), "PRESIGN", { resolve });
    const secondPre = (await json(secondPreResponse)).data!;
    await fetch(String(secondPre.upload_url), { method: "PUT", headers: { "content-type": "image/jpeg" }, body: Buffer.from(jpeg(9)) });
    const secondDone = await handlePhotosRequest(request("/api/photos/finalize", {
      listing_id: f.ids.listing, finalize_token: secondPre.finalize_token, idempotency_key: randomUUID(),
    }, "seller"), "FINALIZE", { resolve });
    expect(secondDone.status).toBe(200);

    const saveResponse = await handlePhotosRequest(request(`/api/listings/${f.ids.listing}/photos`, {
      expected_version: 0,
      photos: [
        { photo_id: secondPre.photo_id, label: "new-first" },
        { photo_id: firstPre.photo_id, label: "saved-second" },
      ],
      idempotency_key: randomUUID(),
    }, "seller", "PATCH"), "SAVE", { resolve });
    expect(saveResponse.status).toBe(200);
    const savedPayload = await json(saveResponse);
    expect(savedPayload.data).toMatchObject({ version: 1, photos: [
      { photo_id: secondPre.photo_id, position: 0, label: "new-first" },
      { photo_id: firstPre.photo_id, position: 1, label: "saved-second" },
    ] });
    const serialized = JSON.stringify(savedPayload);
    for (const secret of ["object_key", "upload_token", "etag", "bucket", "fixture-final-"]) expect(serialized).not.toContain(secret);

    const photoId = String(secondPre.photo_id);
    const readDeps = {
      resolve: async (readRequest: Request, id: string) => {
        const owner = readRequest.headers.get("cookie")?.includes("seller") ?? false;
        const [row] = (await f.db.c.query<{ key: string; public: boolean }>(
          `SELECT p.object_key key,(l.status='ACTIVE') public FROM "ListingPhoto" p JOIN "Listing" l ON l.id=p.listing_id WHERE p.id=$1 AND p.finalized_at IS NOT NULL`, [id])).rows;
        return row ? { ...row, owner } : null;
      },
      fetch: async (key: string) => new Uint8Array(f.store.bytes(key) ?? []),
    };
    const publicRead = await handlePhotoRead(new Request(`https://cardalog.test/api/photos/${photoId}`), photoId, readDeps);
    expect(publicRead.status).toBe(200);
    expect(publicRead.headers.get("cache-control")).toBe("public, max-age=300");
    expect(publicRead.headers.get("vary")).toBeNull();

    await new ListingsService(f.runtime, { user_id: f.ids.seller, session_id: f.session }, f.key)
      .close({ listing_id: f.ids.listing, expected_version: 1, idempotency_key: randomUUID() });
    const neutral = await handlePhotoRead(new Request(`https://cardalog.test/api/photos/${photoId}`), photoId, readDeps);
    expect(neutral.status).toBe(404);
    expect(neutral.headers.get("vary")).toBe("Cookie");
    const ownerRead = await handlePhotoRead(new Request(`https://cardalog.test/api/photos/${photoId}`, { headers: { cookie: "cardalog_test=seller" } }), photoId, readDeps);
    expect(ownerRead.status).toBe(200);
    expect(ownerRead.headers.get("cache-control")).toBe("private, no-store");
    expect(ownerRead.headers.get("vary")).toBe("Cookie");
    expect(logs.every((spy) => spy.mock.calls.length === 0)).toBe(true);
  } finally {
    for (const spy of logs) spy.mockRestore();
    await f.close();
  }
}, 30000);
