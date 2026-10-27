import { describe, expect, test } from "vitest";
import { generateObjectKey, presignPut, verifyPresignedPut, type PresignConfig } from "../../../src/server/photos/s3";

const cfg: PresignConfig = {
  endpoint: "http://127.0.0.1:9000",
  region: "us-east-1",
  bucket: "photos",
  accessKeyId: "AKID",
  secretAccessKey: "secretsecretsecretsecretsecretsecret",
};

describe("S3-compatible presigned PUT (SigV4)", () => {
  test("produces a verifiable URL for the signed key and window", () => {
    const now = Date.parse("2026-10-27T12:00:00Z");
    const put = presignPut(cfg, "owner/listing/abc", "image/jpeg", 1000, now, 900);
    expect(put.url).toContain("X-Amz-Algorithm=AWS4-HMAC-SHA256");
    expect(verifyPresignedPut(cfg, put.url, "owner/listing/abc", now)).toBe(true);
  });
  test("rejects a forged or tampered signature", () => {
    const now = Date.parse("2026-10-27T12:00:00Z");
    const put = presignPut(cfg, "owner/listing/abc", "image/jpeg", 1000, now);
    expect(verifyPresignedPut(cfg, put.url.replace(/X-Amz-Signature=[^&]+/, "X-Amz-Signature=deadbeef"), "owner/listing/abc", now)).toBe(false);
    expect(verifyPresignedPut(cfg, put.url, "owner/listing/OTHER", now)).toBe(false);
  });
  test("rejects an expired signature", () => {
    const now = Date.parse("2026-10-27T12:00:00Z");
    const put = presignPut(cfg, "k", "image/png", 1, now, 900);
    expect(verifyPresignedPut(cfg, put.url, "k", now + 901_000)).toBe(false);
  });
  test("object keys are owner-scoped, random and unique", () => {
    const a = generateObjectKey("owner-a", "listing-1");
    const b = generateObjectKey("owner-a", "listing-1");
    expect(a).toMatch(/^owner-a\/listing-1\/[0-9a-f]{64}$/);
    expect(a).not.toBe(b);
  });
});
