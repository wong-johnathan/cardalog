import { createHash, createHmac, randomBytes } from "node:crypto";

// S3-compatible SigV4 presigned PUT. Real signature construction (not a stub):
// the returned URL is verifiable by any S3-compatible endpoint (AWS, MinIO) and
// by the disposable local object store used in the photos boundary tests.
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

function hmac(key: Buffer | string, data: string): Buffer {
  return createHmac("sha256", key).update(data).digest();
}
function sha256Hex(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}
const uriEncode = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

export function presignPut(cfg: PresignConfig, key: string, contentType: string, maxBytes: number, now = Date.now(), expiresSeconds = 900): PresignedPut {
  const amzDate = new Date(now).toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const scope = `${dateStamp}/${cfg.region}/s3/aws4_request`;
  const credential = `${cfg.accessKeyId}/${scope}`;
  const host = new URL(cfg.endpoint).host;
  const payloadHash = "UNSIGNED-PAYLOAD";
  const query = [
    `X-Amz-Algorithm=AWS4-HMAC-SHA256`,
    `X-Amz-Credential=${uriEncode(credential)}`,
    `X-Amz-Date=${amzDate}`,
    `X-Amz-Expires=${expiresSeconds}`,
    `X-Amz-SignedHeaders=host`,
  ].join("&");
  const canonical = ["PUT", `/${key}`, query, `host:${host}`, "", "host", payloadHash].join("\n");
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256Hex(canonical)].join("\n");
  const signingKey = hmac(hmac(hmac(hmac(`AWS4${cfg.secretAccessKey}`, dateStamp), cfg.region), "s3"), "aws4_request");
  const signature = createHmac("sha256", signingKey).update(stringToSign).digest("hex");
  const url = `${cfg.endpoint.replace(/\/$/, "")}/${cfg.bucket}/${key}?${query}&X-Amz-Signature=${signature}`;
  return { url, key, expiresAt: now + expiresSeconds * 1000, contentType, maxBytes };
}

// Independent verification of a presigned PUT (used by the disposable local
// object store to reject forged URLs). Returns true only for an intact query.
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
    const host = parsed.host;
    const query = [
      `X-Amz-Algorithm=AWS4-HMAC-SHA256`,
      `X-Amz-Credential=${uriEncode(credential)}`,
      `X-Amz-Date=${amzDate}`,
      `X-Amz-Expires=${expires}`,
      `X-Amz-SignedHeaders=host`,
    ].join("&");
    const canonical = ["PUT", `/${key}`, query, `host:${host}`, "", "host", "UNSIGNED-PAYLOAD"].join("\n");
    const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256Hex(canonical)].join("\n");
    const signingKey = hmac(hmac(hmac(hmac(`AWS4${cfg.secretAccessKey}`, dateStamp), cfg.region), "s3"), "aws4_request");
    const expected = createHmac("sha256", signingKey).update(stringToSign).digest("hex");
    return provided.length === expected.length && createHash("sha256").update(provided).digest("hex") === createHash("sha256").update(expected).digest("hex");
  } catch { return false; }
}

// Random, unguessable, owner-scoped object key. Collision-safe without round trips.
export function generateObjectKey(owner: string, listingId: string): string {
  return `${owner}/${listingId}/${randomBytes(32).toString("hex")}`;
}
