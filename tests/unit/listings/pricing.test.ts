import { describe, expect, test } from "vitest";
import { referenceAdjustedPrice, sniffImageMime } from "../../../src/server/listings/pricing";

describe("referenceAdjustedPrice (adjustment -> floor -> round-half-up)", () => {
  test("no adjustment passes reference through", () => {
    expect(referenceAdjustedPrice("100", 0, "0")).toBe("100");
  });
  test("negative adjustment multiplies then floors to the minimum", () => {
    // 100 cents * 0.99 = 99.0 -> floor 99 (>= floor 90) -> round 99.
    expect(referenceAdjustedPrice("100", -100, "90")).toBe("99");
  });
  test("price floor clamps an over-adjusted value", () => {
    // 100 * 0.50 = 50, below floor 90 -> floored to 90 -> 90.
    expect(referenceAdjustedPrice("100", -5000, "90")).toBe("90");
  });
  test("fractional adjustment rounds half-up to the cent", () => {
    // 101 cents * 0.99 = 99.99 -> not floored -> round half-up = 100.
    expect(referenceAdjustedPrice("101", -100, "0")).toBe("100");
    // 101 * 1.005 = 101.505 -> round half-up = 102.
    expect(referenceAdjustedPrice("101", 50, "0")).toBe("102");
  });
  test("positive adjustment is applied", () => {
    expect(referenceAdjustedPrice("200", 1000, "0")).toBe("220");
  });
});

describe("sniffImageMime", () => {
  test("recognizes JPEG, PNG and WebP magic bytes", () => {
    expect(sniffImageMime(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0]))).toBe("image/jpeg");
    expect(sniffImageMime(Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe("image/png");
    expect(sniffImageMime(Uint8Array.from([0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50]))).toBe("image/webp");
  });
  test("rejects unknown content (not extension sniffed)", () => {
    expect(sniffImageMime(Uint8Array.from([0x25, 0x50, 0x44, 0x46]))).toBeNull();
    expect(sniffImageMime(Uint8Array.from([]))).toBeNull();
  });
});
