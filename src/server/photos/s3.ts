import { createHash, createHmac, randomBytes } from "node:crypto";

// S3-compatible SigV4 presigned PUT. Real signature construction (not a stub):
// the returned URL is verifiable by any S3-compatible endpoint (AWS, MinIO) and
// by the disposable local object store used in the photos boundary tests.
//
// The canonical request URI MUST be the exact path the client will PUT. This
// file uses PATH-STYLE addressing: the canonical URI is `/<bucket>/<key>` and
// the emitted URL carries the same `/<bucket>/<key>` path. A signature computed
// over `/<key>` alone would not match what an S3-compatible endpoint derives
// from the request line, so both are built from one shared helper (canonicalUri)
// and the verifier re-derives the bucket+key from the URL it is given rather
// than trusting the caller's key.
export type PresignConfig = Readonly<{
  endpoint: string; // e.g. http://127.0.0.1:9000
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
}>;

export type PresignedPut = Readonly<{
  url: string;
  key: string;
  expiresAt: number;
  contentType: string;
  maxBytes: number;
}>;

// Named presign TTL: a short-lived upload capability. An S3 presigned PUT cannot
// be revoked at the storage layer once issued, so the window is deliberately
// short (see the PhotosService lifecycle for the finalize-time revalidation).
export const PRESIGN_TTL_SECONDS = 600;

function hmac(key: Buffer | string, data: string): Buffer {
  return createHmac("sha256", key).update(data).digest();
}
function sha256Hex(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}
// SigV4 UriEncode: percent-encode, then re-encode the AWS-exempt characters.
export const uriEncode = (s: string) =>
  encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

// Canonical request URI: each path segment URI-encoded, `/` separators kept.
// The same helper is used to build both the canonical URI (signed) and the URL
// path (emitted), so the signed URI and the emitted URI are provably identical.
export function canonicalUri(path: string): string {
  return path.split("/").map(uriEncode).join("/");
}

// Canonical query string: sorted by URI-encoded key, then key=value encoded.
export function canonicalQuery(params: ReadonlyArray<readonly [string, string]>): string {
  return [...params]
    .sort(([a], [b]) => (uriEncode(a) < uriEncode(b) ? -1 : uriEncode(a) > uriEncode(b) ? 1 : 0))
    .map(([k, v]) => `${uriEncode(k)}=${uriEncode(v)}`)
    .join("&");
}

function signRequest(
  cfg: PresignConfig,
  method: "PUT",
  uri: string,
  query: string,
  host: string,
  amzDate: string,
  payloadHash: string,
): string {
  const dateStamp = amzDate.slice(0, 8);
  const scope = `${dateStamp}/${cfg.region}/s3/aws4_request`;
  const canonical = [method, uri, query, `host:${host}`, "", "host", payloadHash].join("\n");
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256Hex(canonical)].join("\n");
  const signingKey = hmac(hmac(hmac(hmac(`AWS4${cfg.secretAccessKey}`, dateStamp), cfg.region), "s3"), "aws4_request");
  return createHmac("sha256", signingKey).update(stringToSign).digest("hex");
}

export function presignPut(cfg: PresignConfig, key: string, contentType: string, maxBytes: number, now = Date.now(), expiresSeconds = PRESIGN_TTL_SECONDS): PresignedPut {
  const amzDate = new Date(now).toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const scope = `${dateStamp}/${cfg.region}/s3/aws4_request`;
  const credential = `${cfg.accessKeyId}/${scope}`;
  const host = new URL(cfg.endpoint).host;
  const payloadHash = "UNSIGNED-PAYLOAD";
  const params: ReadonlyArray<readonly [string, string]> = [
    ["X-Amz-Algorithm", "AWS4-HMAC-SHA256"],
    ["X-Amz-Credential", credential],
    ["X-Amz-Date", amzDate],
    ["X-Amz-Expires", String(expiresSeconds)],
    ["X-Amz-SignedHeaders", "host"],
  ];
  const query = canonicalQuery(params);
  // Path-style: the signed URI and the emitted path are the SAME `/bucket/key`.
  const uri = canonicalUri(`/${cfg.bucket}/${key}`);
  const signature = signRequest(cfg, "PUT", uri, query, host, amzDate, payloadHash);
  const url = `${cfg.endpoint.replace(/\/$/, "")}${uri}?${query}&X-Amz-Signature=${signature}`;
  return { url, key, expiresAt: now + expiresSeconds * 1000, contentType, maxBytes };
}

// Independent verification of a presigned PUT (used by the disposable local
// object store to reject forged URLs). Returns true only for an intact query
// whose canonical request — reconstructed from the URL's own path and query —
// reproduces the presented signature, and whose bucket matches the configured
// bucket (no cross-bucket confusion).
export function verifyPresignedPut(cfg: PresignConfig, url: string, key: string, now = Date.now()): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.searchParams.get("X-Amz-Algorithm") !== "AWS4-HMAC-SHA256") return false;
    const provided = parsed.searchParams.get("X-Amz-Signature");
    if (!provided) return false;
    const amzDate = parsed.searchParams.get("X-Amz-Date");
    const expires = Number(parsed.searchParams.get("X-Amz-Expires"));
    if (!amzDate || !Number.isFinite(expires)) return false;
    const dateStamp = amzDate.slice(0, 8);
    const signedAt = Date.parse(`${amzDate.slice(0, 4)}-${amzDate.slice(4, 6)}-${amzDate.slice(6, 8)}T${amzDate.slice(9, 11)}:${amzDate.slice(11, 13)}:${amzDate.slice(13, 15)}Z`);
    if (!Number.isFinite(signedAt) || now > signedAt + expires * 1000 || now < signedAt - 60_000) return false;
    const scope = `${dateStamp}/${cfg.region}/s3/aws4_request`;
    const credential = `${cfg.accessKeyId}/${scope}`;
    if (parsed.searchParams.get("X-Amz-Credential") !== credential) return false;
    if (parsed.searchParams.get("X-Amz-SignedHeaders") !== "host") return false;
    // Derive bucket + key from the URL itself; reject a foreign bucket.
    const segments = parsed.pathname.split("/").filter((s) => s.length > 0);
    if (segments.length < 2 || segments[0] !== cfg.bucket) return false;
    const derivedKey = segments.slice(1).map((s) => decodeURIComponent(s)).join("/");
    if (derivedKey !== key) return false;
    // The URL's own (already percent-encoded) path IS the canonical URI; the
    // signer emitted exactly this path, so it is used verbatim (no re-encode).
    const uri = parsed.pathname;
    // Reconstruct the canonical query from the raw (already-encoded) query
    // string, dropping only the signature parameter; sort defensively.
    const query = parsed.search.slice(1).split("&")
      .filter((p) => p.length > 0 && !p.startsWith("X-Amz-Signature="))
      .sort()
      .join("&");
    const expected = signRequest(cfg, "PUT", uri, query, parsed.host, amzDate, "UNSIGNED-PAYLOAD");
    return provided.length === expected.length && createHash("sha256").update(provided).digest("hex") === createHash("sha256").update(expected).digest("hex");
  } catch { return false; }
}

// Random, unguessable, owner-scoped object key. Collision-safe without round trips.
export function generateObjectKey(owner: string, listingId: string): string {
  return `${owner}/${listingId}/${randomBytes(32).toString("hex")}`;
}
