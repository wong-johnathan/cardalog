import { describe, expect, test, vi } from "vitest";
import { handlePhotoRead } from "../../../src/server/photos/read";

vi.mock("server-only", () => ({}));
const id = "00000000-0000-4000-8000-000000000001";
const jpeg = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0]);

describe("opaque finalized photo read", () => {
  test("proxies anonymous ACTIVE bytes without redirect or storage identity", async () => {
    const response = await handlePhotoRead(new Request(`http://localhost/api/photos/${id}`), id, {
      resolve: async () => ({ key: "private/bucket/key", public: true, owner: false }),
      fetch: async () => jpeg,
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/jpeg");
    expect(response.headers.get("location")).toBeNull();
    expect(await response.arrayBuffer()).toEqual(jpeg.buffer);
  });

  test.each([
    { row: null, status: 404 },
    { row: { key: "private/key", public: false, owner: false }, status: 404 },
  ])("returns a neutral no-store miss for inaccessible targets", async ({ row, status }) => {
    const fetch = vi.fn(async () => jpeg);
    const response = await handlePhotoRead(new Request(`http://localhost/api/photos/${id}`), id, { resolve: async () => row, fetch });
    expect(response.status).toBe(status);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("vary")?.toLowerCase().split(",").map((value) => value.trim())).toContain("cookie");
    expect(await response.text()).not.toContain("private/key");
    expect(fetch).not.toHaveBeenCalled();
  });

  test("fails closed when object bytes do not sniff as a permitted image", async () => {
    const response = await handlePhotoRead(new Request(`http://localhost/api/photos/${id}`), id, {
      resolve: async () => ({ key: "private/key", public: false, owner: true }), fetch: async () => new Uint8Array([1, 2, 3]),
    });
    expect(response.status).toBe(404);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("vary")?.toLowerCase().split(",").map((value) => value.trim())).toContain("cookie");
  });

  test("varies owner-only bytes on Cookie without making public bytes private", async () => {
    const owner = await handlePhotoRead(new Request(`http://localhost/api/photos/${id}`), id, {
      resolve: async () => ({ key: "private/key", public: false, owner: true }), fetch: async () => jpeg,
    });
    expect(owner.headers.get("cache-control")).toBe("private, no-store");
    expect(owner.headers.get("vary")?.toLowerCase().split(",").map((value) => value.trim())).toContain("cookie");

    const publicResponse = await handlePhotoRead(new Request(`http://localhost/api/photos/${id}`), id, {
      resolve: async () => ({ key: "private/key", public: true, owner: false }), fetch: async () => jpeg,
    });
    expect(publicResponse.headers.get("cache-control")).toBe("public, max-age=300");
    expect(publicResponse.headers.get("vary")).toBeNull();
  });
});
