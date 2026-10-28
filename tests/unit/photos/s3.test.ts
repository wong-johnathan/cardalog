import { describe, expect, test } from "vitest";
import { createHash, createHmac } from "node:crypto";
import { canonicalQuery, canonicalUri, generateObjectKey, presignConditionalCopy, presignPut, verifyPresignedPut, type PresignConfig } from "../../../src/server/photos/s3";

const cfg: PresignConfig = {
  endpoint: "http://127.0.0.1:9000",
  region: "us-east-1",
  bucket: "photos",
  accessKeyId: "AKID",
  secretAccessKey: "secretsecretsecretsecretsecretsecret",
};

// An INDEPENDENT SigV4 reconstruction — deliberately a separate implementation
// from src/server/photos/s3.ts, used as the oracle. It derives the canonical
// request purely from the emitted URL and recomputes the signature from first
// principles. This is NOT the in-repo verifier: if the signer and this oracle
// disagree, the test fails (a self-verifier cannot prove the signer correct).
function independentSigV4(url: string, secretAccessKey: string, region: string, headers: Readonly<Record<string, string>> = {}): string {
  const u = new URL(url);
  const signature = u.searchParams.get("X-Amz-Signature")!;
  const amzDate = u.searchParams.get("X-Amz-Date")!;
  const dateStamp = amzDate.slice(0, 8);
  const scope = `${dateStamp}/${region}/s3/aws4_request`;
  // Canonical query: raw query string minus the signature, sorted (already
  // percent-encoded by the signer; use the raw bytes, never re-encode).
  const query = u.search
    .slice(1)
    .split("&")
    .filter((p) => p.length > 0 && !p.startsWith("X-Amz-Signature="))
    .sort()
    .join("&");
  // Canonical URI: the URL's own already-encoded path verbatim (path-style).
  const uri = u.pathname;
  const signedHeaders = u.searchParams.get("X-Amz-SignedHeaders")!;
  const canonicalHeaders = signedHeaders.split(";").map((name) => `${name}:${name === "host" ? u.host : headers[name]}`).join("\n") + "\n";
  const canonical = ["PUT", uri, query, canonicalHeaders, signedHeaders, "UNSIGNED-PAYLOAD"].join("\n");
  const hash = (s: string) => createHash("sha256").update(s).digest("hex");
  const hmac = (key: string | Buffer, s: string) => createHmac("sha256", key).update(s).digest();
  const signingKey = hmac(hmac(hmac(hmac(`AWS4${secretAccessKey}`, dateStamp), region), "s3"), "aws4_request");
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, hash(canonical)].join("\n");
  void signature;
  return createHmac("sha256", signingKey).update(stringToSign).digest("hex");
}

describe("S3-compatible presigned PUT (SigV4)", () => {
  test("signs the same path-style URI it emits (independent reconstruction, not the in-repo verifier)", () => {
    const now = Date.parse("2026-10-27T12:00:00Z");
    const key = "owner/listing/abc";
    const put = presignPut(cfg, key, "image/jpeg", 1000, now, 900);
    const u = new URL(put.url);
    // The signed URI is the path-style bucket+key path.
    expect(u.pathname).toBe(`/${cfg.bucket}/${key}`);
    // An independent SigV4 reconstruction over the emitted URL reproduces the
    // exact signature the signer produced (signed URI === emitted URI).
    expect(independentSigV4(put.url, cfg.secretAccessKey, cfg.region)).toBe(u.searchParams.get("X-Amz-Signature"));
  });

  test("canonical URI and query helpers are stable and path-style", () => {
    expect(canonicalUri("/photos/owner/listing/abc")).toBe("/photos/owner/listing/abc");
    expect(canonicalUri("/photos/owner/with space/!x")).toBe("/photos/owner/with%20space/%21x");
    expect(canonicalQuery([["b", "2"], ["a", "1"], ["X-Amz-Date", "d"]])).toMatch(/^X-Amz-Date=d&a=1&b=2$/);
  });

  test("bucket variation changes the signed path and breaks a wrong-bucket verifier", () => {
    const now = Date.parse("2026-10-27T12:00:00Z");
    const put = presignPut(cfg, "owner/listing/abc", "image/jpeg", 1000, now, 900);
    const other: PresignConfig = { ...cfg, bucket: "other" };
    // Same URL verified against a different configured bucket must be rejected.
    expect(verifyPresignedPut(other, put.url, "owner/listing/abc", now)).toBe(false);
    // And a URL whose path targets a different bucket must also be rejected.
    const forged = put.url.replace(`/${cfg.bucket}/`, "/other/");
    expect(verifyPresignedPut(cfg, forged, "owner/listing/abc", now)).toBe(false);
  });

  test("independent oracle accepts AWS-compatible dotted and hyphenated bucket paths", () => {
    const now = Date.parse("2026-10-27T12:00:00Z");
    for (const bucket of ["my-photo.bucket", "photo-bucket-2"]) {
      const varied = { ...cfg, bucket };
      const put = presignPut(varied, "owner/listing/encoded % photo", "image/jpeg", 1000, now, 900);
      expect(new URL(put.url).pathname).toBe(`/${bucket}/owner/listing/encoded%20%25%20photo`);
      expect(independentSigV4(put.url, varied.secretAccessKey, varied.region)).toBe(new URL(put.url).searchParams.get("X-Amz-Signature"));
    }
  });

  test("encoding variation round-trips sign -> independent verify", () => {
    const now = Date.parse("2026-10-27T12:00:00Z");
    const key = "owner/listing/with space and ! bang";
    const put = presignPut(cfg, key, "image/png", 1000, now, 900);
    expect(verifyPresignedPut(cfg, put.url, key, now)).toBe(true);
    expect(independentSigV4(put.url, cfg.secretAccessKey, cfg.region)).toBe(new URL(put.url).searchParams.get("X-Amz-Signature"));
  });

  test("derives the canonical URI from an endpoint path prefix", () => {
    const now = Date.parse("2026-10-27T12:00:00Z");
    const prefixed = { ...cfg, endpoint: "http://127.0.0.1:9000/storage/v1" };
    const put = presignPut(prefixed, "owner/listing/with space", "image/png", 1000, now, 900);
    expect(new URL(put.url).pathname).toBe("/storage/v1/photos/owner/listing/with%20space");
    expect(independentSigV4(put.url, prefixed.secretAccessKey, prefixed.region)).toBe(new URL(put.url).searchParams.get("X-Amz-Signature"));
    expect(verifyPresignedPut(prefixed, put.url, "owner/listing/with space", now)).toBe(true);
  });

  test("rejects object keys whose dot or empty segments can be normalized by URL parsers", () => {
    for (const key of ["owner/./photo", "owner/../photo", "owner//photo", "/owner/photo", "owner/photo/"]) {
      expect(() => presignPut(cfg, key, "image/jpeg", 1)).toThrow("UNSAFE_OBJECT_KEY");
    }
  });

  test("conditionally signs an immutable server-side copy including prefix and source precondition", () => {
    const prefixed = { ...cfg, endpoint: "http://127.0.0.1:9000/storage" };
    const copy = presignConditionalCopy(prefixed, "owner/listing/staging/id", "owner/listing/final/id", "\"etag\"", Date.parse("2026-10-27T12:00:00Z"));
    expect(new URL(copy.url).pathname).toBe("/storage/photos/owner/listing/final/id");
    expect(new URL(copy.url).searchParams.get("X-Amz-SignedHeaders")).toBe("host;x-amz-copy-source;x-amz-copy-source-if-match");
    expect(independentSigV4(copy.url, prefixed.secretAccessKey, prefixed.region, copy.headers)).toBe(new URL(copy.url).searchParams.get("X-Amz-Signature"));
    expect(() => presignConditionalCopy(prefixed, "owner/../source", "owner/final/id", "\"etag\"")).toThrow("UNSAFE_OBJECT_KEY");
  });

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
