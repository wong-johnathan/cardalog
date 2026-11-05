import { describe, expect, test, vi } from "vitest";
import {
  BulkRowResultSchema, ListingPhotoSchema, MarketplaceQuerySchema,
  PhotoFinalizeResultSchema, PhotoPresignSchema, PhotoSaveRequestSchema,
} from "../../../src/contracts/listings";

vi.mock("server-only", () => ({}));

const id = "00000000-0000-4000-8000-000000000001";

describe("F3 listing contracts", () => {
  test("normalizes the bounded marketplace query and listing sorts", () => {
    expect(MarketplaceQuerySchema.parse({ q: "  lotus  ", page: "2", page_size: "100", sort: "price_desc" })).toEqual({
      game: "ALL", q: "lotus", page: 2, page_size: 100, sort: "price_desc",
    });
    expect(() => MarketplaceQuerySchema.parse({ page_size: 101 })).toThrow();
    expect(() => MarketplaceQuerySchema.parse({ sort: "relevance" })).toThrow();
  });

  test("all browser photo DTOs expose only opaque same-origin image references", () => {
    const photo = { photo_id: id, image_url: `/api/photos/${id}`, position: 0, label: "front" };
    expect(ListingPhotoSchema.parse(photo)).toEqual(photo);
    expect(() => ListingPhotoSchema.parse({ ...photo, object_key: "private/key" })).toThrow();
    expect(PhotoFinalizeResultSchema.parse({ listing_id: id, photos: [photo] }).photos).toEqual([photo]);
    expect(() => PhotoPresignSchema.parse({
      photo_id: id, listing_id: id, object_key: "private/key", upload_url: "https://upload.invalid/x",
      upload_method: "PUT", content_type: "image/jpeg", position: 0, label: "", finalize_token: "x", expires_at: "2026-01-01T00:00:00.000Z",
    })).toThrow();
  });

  test("photo save is strict, ordered, duplicate-free and bounded", () => {
    const request = { expected_version: 4, photos: [{ photo_id: id, label: "front" }], idempotency_key: "save-1" };
    expect(PhotoSaveRequestSchema.parse(request)).toEqual(request);
    expect(() => PhotoSaveRequestSchema.parse({ ...request, photos: [...request.photos, ...request.photos] })).toThrow();
    expect(() => PhotoSaveRequestSchema.parse({ ...request, extra: true })).toThrow();
  });

  test("bulk truth includes UNKNOWN without relabeling absence as failure", () => {
    expect(BulkRowResultSchema.parse({ row_index: 0, variant_id: id, condition: "NM", outcome: "UNKNOWN", listing_id: null, receipt_id: null, error_code: "NOT_COMMITTED_YET" }).outcome).toBe("UNKNOWN");
  });
});
