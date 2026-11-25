import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { handlePhotosRequest } from "../../../src/server/photos/http";
import type { PhotosService } from "../../../src/server/photos/service";

vi.mock("server-only", () => ({}));

const headers = { "content-type": "application/json", origin: "https://cardalog.test" };
const service = (overrides: Partial<PhotosService>) => overrides as PhotosService;

describe("photo pending recovery HTTP adapter", () => {
  beforeEach(() => vi.stubEnv("CARDALOG_TRUSTED_ORIGIN", "https://cardalog.test"));
  afterEach(() => vi.unstubAllEnvs());
  test("owner GET returns the current upload projection without requiring a JSON body", async () => {
    const reconcile = vi.fn().mockResolvedValue({ listing_id: "00000000-0000-4000-8000-000000000001" });
    const response = await handlePhotosRequest(
      new Request("https://cardalog.test/api/listings/00000000-0000-4000-8000-000000000001/photo-uploads"),
      "UPLOADS",
      { resolve: async () => service({ reconcile }) },
    );
    expect(response.status).toBe(200);
    expect(reconcile).toHaveBeenCalledWith({ listing_id: "00000000-0000-4000-8000-000000000001", photo_ids: [], mutation: null, probe_photo_id: null });
  });

  test("reconcile accepts only the bounded strict DTO on a same-origin POST", async () => {
    const reconcile = vi.fn().mockResolvedValue({ pending: [] });
    const body = { listing_id: "00000000-0000-4000-8000-000000000001", photo_ids: [], mutation: null, probe_photo_id: null };
    const response = await handlePhotosRequest(
      new Request("https://cardalog.test/api/photos/reconcile", { method: "POST", headers, body: JSON.stringify(body) }),
      "RECONCILE",
      { resolve: async () => service({ reconcile }) },
    );
    expect(response.status).toBe(200);
    expect(reconcile).toHaveBeenCalledWith(body);
  });

  test("finalize-winner abandonment maps to the stable 409 code", async () => {
    const abandon = vi.fn().mockRejectedValue(new Error("PHOTO_ALREADY_FINALIZED"));
    const body = { listing_id: "00000000-0000-4000-8000-000000000001", photo_id: "00000000-0000-4000-8000-000000000002", expected_version: 0, confirmation: "ABANDON_UNFINISHED_UPLOAD", idempotency_key: "retry-key" };
    const response = await handlePhotosRequest(
      new Request("https://cardalog.test/api/photos/abandon", { method: "POST", headers, body: JSON.stringify(body) }),
      "ABANDON",
      { resolve: async () => service({ abandon }) },
    );
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ ok: false, error: { code: "PHOTO_ALREADY_FINALIZED" } });
  });
});
